import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { createInput, runSchema, type resumeInput, type Run } from "./contracts.ts";
import { boundOutput, completionEnvelope, OUTPUT_LIMIT, selectFinalOnly, selectOutput, type OutputSelection } from "./output.ts";
import { compareQueueOrder, extractOneSentenceSummary, queuePositions } from "./status.ts";
import {
  defaultSummarizer,
  fallbackSummary,
  SUMMARY_EXCERPT_LIMIT,
  SUMMARY_INTERVAL_MS,
  SUMMARY_MIN_INTERVAL_MS,
  type StatusSummarizer,
} from "./summarizer.ts";
import { outputFingerprint, SummaryScheduler } from "./summary-scheduler.ts";
import { declaresComplete, graceMsFor, noticeMessage, resumeMessage, scheduleTimeout, windDownMessage, type SettledStatus } from "./timeout.ts";
import { readRecentTurns, type TurnFacts } from "./transcript.ts";

const WORKING = ["starting", "running", "winding-down"] as const;
const WORKING_SQL = WORKING.map(status => `'${status}'`).join(", ");
const MAX_QUEUED_PER_ROOT = 64;
const MAX_SPAWN_ATTEMPTS = 3;
const CONTINUATION_GRACE_MS = 60_000;
const DEFAULT_QUIET_MS = 1_500;
const RECONCILE_CONCURRENCY = 4;
const WOUND_DOWN = "Time limit reached; the worker wrapped up when asked but reported the task incomplete.";
const RESTATEMENT_PROMPT =
  "Your last reply was empty or unreadable, so your owner received no report. Reply now with your complete final report as a single message, and call no tools after it.";
const isWorking = (run: Run) => (WORKING as readonly string[]).includes(run.status);

interface SettingsValue {
  maxDepth: number;
  maxConcurrent: number;
  defaultTimeout: number;
  localSummariesOnly?: boolean;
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

function isNotFoundError(cause: unknown): boolean {
  if (!cause) return false;
  if (typeof cause === "object") {
    const obj = cause as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
    if (obj.status === 404 || obj.statusCode === 404) return true;
    if (typeof obj.code === "string" && /not_found/i.test(obj.code)) return true;
    if (typeof obj.message === "string" && /\b404\b|thread_not_found|not found|missing thread/i.test(obj.message)) {
      return true;
    }
  }
  const text = String(cause);
  return /\b404\b|thread_not_found|not found|missing thread/i.test(text);
}

/** True only for timeout housekeeping steers emitted by this plugin, not restatements or child completions. */
function isHousekeepingQueueRow(
  pluginId: string,
  row: { originPluginId?: string | null; content?: readonly { type?: string; text?: string }[] },
): boolean {
  if (row.originPluginId !== pluginId) return false;
  const text = (row.content ?? [])
    .filter(part => part.type === "text" && typeof part.text === "string")
    .map(part => part.text!.trim())
    .join("\n");
  return text.startsWith("Time check:") || text.startsWith("Time limit reached.");
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++]!;
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export class Subagents {
  private db;
  private locks = new Map<string, Promise<unknown>>();
  /** Worker threadId -> runId for agent-controlled working runs. */
  private watched = new Map<string, string>();
  /** Run IDs currently inside an active launch/spawn call. */
  private launching = new Set<string>();
  /** First-seen idle timestamp per runId so polled reconcile respects `quietMs` without sleeping. */
  private idleFirstSeen = new Map<string, number>();
  /** Roots scheduled for a microtask queue drain. */
  private pendingDrains = new Set<string>();
  private drainScheduled = false;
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
          return run.control === "agent" && isWorking(run) && !run.settling ? run : undefined;
        } catch {
          return undefined;
        }
      },
      readOutput: async threadId => (await this.bb.sdk.threads.output({ threadId })).output ?? "",
      summarize: (run, excerpt) => this.summarize(run, excerpt),
      commit: (runId, basis, full, summary, fingerprint) =>
        this.commitSummary(runId, basis, full, summary, fingerprint),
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
      this.idleFirstSeen.delete(run.id);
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
    const { queuePosition: _ephemeral, ...persisted } = run;
    void _ephemeral;
    this.db
      .prepare("INSERT INTO runs (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(run.id, JSON.stringify(persisted));
    this.track(run);
    if (options?.publish !== false) {
      this.publishRunsChanged([run]);
    }
  }

  private publishRunsChanged(runs: readonly Pick<Run, "rootThreadId" | "ownerThreadId">[]) {
    const threadIds = new Set(runs.flatMap(run => [run.rootThreadId, run.ownerThreadId]));
    for (const threadId of threadIds) this.bb.realtime.publish("changed", { threadId });
  }

  /**
   * Returns all active (working + queued) runs for `threadId` uncapped, plus up
   * to 100 settled runs newest-first, with root-wide `queuePosition` attached.
   */
  async list(threadId: string) {
    const activeRuns = this.query(
      `(json_extract(data, '$.rootThreadId') = ? OR json_extract(data, '$.ownerThreadId') = ?)
         AND json_extract(data, '$.control') = 'agent'
         AND json_extract(data, '$.status') IN (${WORKING_SQL}, 'queued')`,
      [threadId, threadId],
    );
    const settledRuns = this.query(
      `(json_extract(data, '$.rootThreadId') = ? OR json_extract(data, '$.ownerThreadId') = ?)
         AND json_extract(data, '$.control') = 'agent'
         AND json_extract(data, '$.status') NOT IN (${WORKING_SQL}, 'queued')`,
      [threadId, threadId],
      100,
    );
    const combined = [...activeRuns, ...settledRuns];
    const hydrated = await Promise.all(combined.map(run => this.hydrateExecution(run)));

    const rootsWithQueued = new Set(hydrated.filter(r => r.status === "queued").map(r => r.rootThreadId));
    const positions = new Map<string, number>();
    for (const rootId of rootsWithQueued) {
      const rootPositions = this.queuePositionsForRoot(rootId);
      for (const [id, pos] of rootPositions) positions.set(id, pos);
    }

    const runs = hydrated.map(run => ({
      ...run,
      queuePosition: positions.get(run.id) ?? null,
    }));
    return { runs };
  }

  private async hydrateExecution(run: Run): Promise<Run> {
    const updatedSummary = run.statusSummary
      ? run.statusSummary
      : extractOneSentenceSummary(run.output || run.error || run.task, run.title);
    if (run.providerId && run.model && run.reasoningLevel) {
      if (updatedSummary === run.statusSummary) return run;
      return this.patchMissingFields(run, { statusSummary: updatedSummary });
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
    if (providerId && !run.providerId) patch.providerId = providerId;
    if (model && !run.model) patch.model = model;
    if (reasoningLevel && !run.reasoningLevel) patch.reasoningLevel = reasoningLevel;
    if (updatedSummary && !run.statusSummary) patch.statusSummary = updatedSummary;

    if (Object.keys(patch).length > 0) {
      return this.patchMissingFields(run, patch);
    }
    return run;
  }

  /**
   * Conditionally backfills only fields that are still missing in SQLite so
   * unlocked `list()` hydration never clobbers concurrent updates or status changes.
   */
  private patchMissingFields(run: Run, patch: Record<string, string | null>): Run {
    const entries = Object.entries(patch).filter(([, value]) => value !== null && value !== "");
    if (entries.length === 0) return this.get(run.id);
    const setters = entries
      .map(
        ([key]) =>
          `'$.${key}', CASE WHEN json_extract(data, '$.${key}') IS NULL OR json_extract(data, '$.${key}') = '' THEN ? ELSE json_extract(data, '$.${key}') END`,
      )
      .join(", ");
    const values = entries.map(([, value]) => value);
    this.db.prepare(`UPDATE runs SET data = json_set(data, ${setters}) WHERE id = ?`).run(...values, run.id);
    this.publishRunsChanged([run]);
    return this.get(run.id);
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
    const input = {
      title: run.title,
      task: run.task,
      status: run.status,
      error: run.error,
      excerpt: excerptSource.slice(-SUMMARY_EXCERPT_LIMIT),
    };
    const settings = await this.settings().catch(() => null);
    if (settings?.localSummariesOnly) {
      return fallbackSummary(input);
    }
    return this.summarizer(input);
  }

  private commitSummary(
    runId: string,
    basis: Run,
    full: string,
    summary: string,
    fingerprint: string,
  ): Promise<boolean> {
    return this.serial(runId, async () => {
      if (this.disposed) return true;
      let fresh: Run;
      try {
        fresh = this.get(runId);
      } catch {
        return true;
      }
      if (fresh.control !== "agent" || !isWorking(fresh) || fresh.settling) return true;
      if (
        fresh.status !== basis.status ||
        fresh.resumeCount !== basis.resumeCount ||
        fresh.lifecycleRevision !== basis.lifecycleRevision
      ) {
        return false;
      }
      fresh.output = full.slice(0, OUTPUT_LIMIT);
      fresh.statusSummary = summary;
      fresh.summaryFingerprint = fingerprint;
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

  /** Clears continuation markers and starts the execution clock when BB activates the worker. */
  observeActive(threadId: string): void {
    if (this.disposed) return;
    const runId = this.watched.get(threadId);
    if (!runId) return;
    this.idleFirstSeen.delete(runId);
    void this.serial(runId, async () => {
      if (this.disposed) return;
      const run = this.get(runId);
      if (run.control !== "agent" || !isWorking(run) || run.settling) return;
      if (run.status === "starting" && !run.pendingResume) {
        run.awaitingDispatch = null;
        run.awaitingDispatchKind = null;
        this.startClock(run);
        run.lifecycleRevision += 1;
        run.statusSummary = "Working in the background.";
        run.summaryUpdatedAt = Date.now();
        this.save(run);
        return;
      }
      if (run.continuation) {
        run.continuation = null;
        run.lifecycleRevision += 1;
        run.statusSummary = "Working in its next turn.";
        run.summaryUpdatedAt = Date.now();
        this.save(run);
      }
    }).catch(cause => this.bb.log.warn(`Subagent active transition: ${String(cause)}`));
  }

  /** Starts the timeout clock when BB dispatches the exact held message for a run. */
  observeMessageDispatched(entry: { id: string; threadId: string }): void {
    if (this.disposed) return;
    const runId = this.watched.get(entry.threadId);
    if (!runId) return;
    void this.serial(runId, async () => {
      if (this.disposed) return;
      const run = this.get(runId);
      if (run.control !== "agent" || !isWorking(run) || run.settling) return;
      const matchesExact = run.awaitingDispatch !== null && run.awaitingDispatch === entry.id;
      const matchesInitialPending =
        run.status === "starting" && run.awaitingDispatch === null && !run.pendingResume;
      if (!matchesExact && !matchesInitialPending) return;

      run.awaitingDispatch = null;
      run.awaitingDispatchKind = null;
      this.idleFirstSeen.delete(run.id);
      if (run.status === "starting" && !run.pendingResume) {
        this.startClock(run);
        run.lifecycleRevision += 1;
        run.statusSummary = "Working in the background.";
        run.summaryUpdatedAt = Date.now();
      }
      this.save(run);
    }).catch(cause => this.bb.log.warn(`Subagent dispatch transition: ${String(cause)}`));
  }

  /** Releases a slot or settles when the exact BB-queued turn a run awaits is cancelled. */
  observeMessageCancelled(entry: { id: string; threadId: string }): void {
    if (this.disposed) return;
    const runId = this.watched.get(entry.threadId);
    if (!runId) return;
    void this.serial(runId, async () => {
      if (this.disposed) return;
      const run = this.get(runId);
      if (run.control !== "agent" || !isWorking(run) || run.settling) return;
      const matchesExact = run.awaitingDispatch !== null && run.awaitingDispatch === entry.id;
      const matchesInitialPending =
        run.status === "starting" && run.awaitingDispatch === null && !run.pendingResume;
      if (!matchesExact && !matchesInitialPending) return;

      const kind = run.awaitingDispatchKind ?? (run.resumeCount > 0 ? "resume" : "start");
      run.awaitingDispatch = null;
      run.awaitingDispatchKind = null;
      run.lifecycleRevision += 1;
      this.save(run);

      if (kind === "restatement") {
        await this.settleIdle(run, undefined, { skipQuiet: true });
      } else {
        const reason =
          kind === "resume"
            ? "Queued resume message was cancelled before the worker ran."
            : "Queued start message was cancelled before the worker ran.";
        await this.finish(run, "killed", reason);
      }
    }).catch(cause => this.bb.log.warn(`Subagent cancel transition: ${String(cause)}`));
  }

  /** Lightweight queue-order query for a single root without parsing full run payloads. */
  private queuePositionsForRoot(rootThreadId: string): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT id,
                json_extract(data, '$.depth') AS depth,
                json_extract(data, '$.queueSeq') AS queueSeq,
                json_extract(data, '$.queuedAt') AS queuedAt,
                json_extract(data, '$.createdAt') AS createdAt
         FROM runs
         WHERE json_extract(data, '$.rootThreadId') = ?
           AND json_extract(data, '$.control') = 'agent'
           AND json_extract(data, '$.status') = 'queued'`,
      )
      .all(rootThreadId) as {
      id: string;
      depth: number;
      queueSeq: number | null;
      queuedAt: number | null;
      createdAt: number;
    }[];
    const items = rows.map(row => ({
      ...row,
      rootThreadId,
      control: "agent" as const,
      status: "queued" as const,
    }));
    return queuePositions(items);
  }

  queuePositionFor(run: Pick<Run, "id" | "rootThreadId" | "status">): number | null {
    if (run.status !== "queued") return null;
    return this.queuePositionsForRoot(run.rootThreadId).get(run.id) ?? null;
  }

  status(caller: string, id?: string) {
    if (id) {
      const run = this.get(id);
      if (!this.owns(caller, run)) throw new Error("This subagent belongs to another thread.");
      return [{ ...run, queuePosition: this.queuePositionFor(run) }];
    }
    const root = this.byThread(caller)?.rootThreadId ?? caller;
    const positions = this.queuePositionsForRoot(root);
    const runs = this.query("json_extract(data, '$.rootThreadId') = ?", [root])
      .filter(run => this.owns(caller, run))
      .slice(0, 100);
    return runs.map(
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

  private queuedForRoot(rootThreadId: string): Run[] {
    const rows = this.db
      .prepare(
        `SELECT data FROM runs
         WHERE json_extract(data, '$.rootThreadId') = ?
           AND json_extract(data, '$.control') = 'agent'
           AND json_extract(data, '$.status') = 'queued'
         ORDER BY json_extract(data, '$.depth') DESC,
                  CASE WHEN json_extract(data, '$.queueSeq') IS NULL THEN 0 ELSE 1 END ASC,
                  json_extract(data, '$.queueSeq') ASC,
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

  private allocateQueueSeqInTx(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(json_extract(data, '$.queueSeq')), 0) AS maxSeq FROM runs")
      .get() as { maxSeq: number };
    return (row?.maxSeq ?? 0) + 1;
  }

  private claimInTx(rootThreadId: string, settings: SettingsValue): Run[] {
    if (this.disposed) return [];
    const working = this.workingForRoot(rootThreadId);
    const queue = this.queuedForRoot(rootThreadId);
    const claimed: Run[] = [];
    const now = Date.now();
    // Preserve escape capacity even if maxConcurrent was lowered below already-working parent runs.
    const workingParents = working.filter(r => r.depth < settings.maxDepth).length;
    const breakerBase = Math.max(settings.maxConcurrent, workingParents);
    const breakerCeiling = Math.min(32, breakerBase + Math.max(0, settings.maxDepth - 1));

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
      pick.lifecycleRevision += 1;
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
        if (run.queueSeq === null) {
          run.queueSeq = this.allocateQueueSeqInTx();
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

  private async checkThreadLiveness(threadId: string): Promise<"alive" | "gone" | "transient"> {
    try {
      const thread = await this.bb.sdk.threads.get({ threadId });
      return thread.archivedAt || thread.deletedAt ? "gone" : "alive";
    } catch (cause) {
      return isNotFoundError(cause) ? "gone" : "transient";
    }
  }

  private async pruneAndDrainRoots(rootThreadIds: readonly string[]) {
    if (this.disposed || rootThreadIds.length === 0) return;
    const settings = await this.settings();
    const livenessCache = new Map<string, "alive" | "gone" | "transient">();
    const checkCached = async (threadId: string) => {
      const existing = livenessCache.get(threadId);
      if (existing) return existing;
      const state = await this.checkThreadLiveness(threadId);
      livenessCache.set(threadId, state);
      return state;
    };

    for (const rootThreadId of rootThreadIds) {
      if (this.disposed) return;
      const queuedRuns = this.queuedForRoot(rootThreadId);
      if (queuedRuns.length === 0) continue;

      const rootState = await checkCached(rootThreadId);
      if (rootState === "transient") continue;

      let canDrain = true;
      for (const run of queuedRuns) {
        if (this.disposed) return;
        const ownerState = rootState === "gone" ? "gone" : await checkCached(run.ownerThreadId);
        if (ownerState === "gone") {
          await this.serial(run.id, async () => {
            const fresh = this.get(run.id);
            if (fresh.status !== "queued" || fresh.control !== "agent") return;
            this.cancelQueuedInPlace(fresh, "Owner thread archived or deleted before the subagent started.");
          });
        } else if (ownerState === "transient") {
          // Defer draining this root until owner liveness can be verified.
          canDrain = false;
        }
      }
      if (!canDrain || rootState === "gone") continue;

      const claimed = this.claim(rootThreadId, settings);
      for (const run of claimed) {
        void this.launch(run, { inline: false }).catch(cause =>
          this.bb.log.warn(`Subagent background launch ${run.id}: ${String(cause)}`),
        );
      }
    }
  }

  private async drainRoots(rootThreadIds: readonly string[]) {
    await this.pruneAndDrainRoots(rootThreadIds);
  }

  async drainAll() {
    if (this.disposed) return;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT json_extract(data, '$.rootThreadId') AS rootThreadId
         FROM runs
         WHERE json_extract(data, '$.control') = 'agent'
           AND json_extract(data, '$.status') = 'queued'`,
      )
      .all() as { rootThreadId: string }[];
    await this.pruneAndDrainRoots(rows.map(row => row.rootThreadId));
  }

  private cancelQueuedInPlace(run: Run, reason: string, options?: { publish?: boolean }) {
    if (run.pendingResume) {
      run.status = run.pendingResume.previous;
      run.pendingResume = null;
      run.queuedAt = null;
      run.queueSeq = null;
      run.admittedAt = null;
      run.lifecycleRevision += 1;
      run.statusSummary = extractOneSentenceSummary(run.output || run.error || run.task, run.title);
      run.summaryUpdatedAt = Date.now();
      this.save(run, options);
      return;
    }
    run.status = "killed";
    run.error = reason;
    run.queuedAt = null;
    run.queueSeq = null;
    run.admittedAt = null;
    run.lifecycleRevision += 1;
    run.statusSummary = "Stopped before it started.";
    run.summaryUpdatedAt = Date.now();
    this.save(run, options);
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
      summaryFingerprint: null,
      lifecycleRevision: 0,
      createdAt: now,
      queuedAt: now,
      queueSeq: null,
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
      settling: null,
      awaitingDispatch: null,
      awaitingDispatchKind: null,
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
    let shouldPostReconcile = false;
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
      run.queueSeq = null;
      run.lifecycleRevision += 1;
      if (child.status === "pending") {
        run.status = "starting";
        run.statusSummary = "Waiting for BB to start the worker.";
        try {
          const rows = await this.bb.sdk.threads.queue.list({ threadId: child.id });
          const held = rows.find(row => row.threadId === child.id);
          if (held?.id) {
            run.awaitingDispatch = held.id;
            run.awaitingDispatchKind = "start";
          }
        } catch {
          // Leave awaitingDispatch null; pending status + message.dispatched/cancelled still tracks it.
        }
      } else {
        this.startClock(run);
        run.statusSummary = extractOneSentenceSummary(run.task, `Working on ${run.title}.`);
        shouldPostReconcile = true;
      }
      run.summaryUpdatedAt = Date.now();
      this.save(run);
    } catch (cause) {
      run.status = "failed";
      run.error = String(cause);
      run.queuedAt = null;
      run.queueSeq = null;
      run.lifecycleRevision += 1;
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

    // Run post-spawn reconcile after clearing `launching` so it doesn't skip itself.
    if (shouldPostReconcile) {
      await this.reconcileOne(this.get(run.id)).catch(cause =>
        this.bb.log.warn(`Subagent reconciliation: ${String(cause)}`),
      );
    }
    return this.get(run.id);
  }

  private applyResumeDelivered(
    run: Run,
    sent: { delivery?: string; queuedMessage?: { id?: string } } | null | undefined,
    baselineSeq: number | null,
    now = Date.now(),
  ) {
    run.resumeCount += 1;
    run.error = null;
    run.cleanupPending = false;
    run.pendingResume = null;
    run.queuedAt = null;
    run.queueSeq = null;
    run.sinceSeq = baselineSeq;
    run.outputCheck = null;
    run.outputWarning = null;
    run.continuation = null;
    run.restatementRequested = false;
    run.summaryFingerprint = null;
    run.lifecycleRevision += 1;

    if (sent && sent.delivery === "queued" && sent.queuedMessage?.id) {
      run.status = "starting";
      run.awaitingDispatch = sent.queuedMessage.id;
      run.awaitingDispatchKind = "resume";
      run.deadline = null;
      run.graceDeadline = null;
      run.notices = [];
      run.statusSummary = "Waiting for BB to start the resumed worker.";
    } else {
      run.awaitingDispatch = null;
      run.awaitingDispatchKind = null;
      this.startClock(run, now);
      run.statusSummary = "Resumed; continuing where it left off.";
    }
    run.summaryUpdatedAt = now;
    this.save(run);
  }

  private async deliverResumeLocked(run: Run, options: { inline: boolean }): Promise<Run> {
    if (!run.threadId || !run.pendingResume) throw new Error("Subagent resume state is incomplete.");
    const pending = run.pendingResume;
    const before = {
      status: pending.previous,
      error: run.error,
      pendingResume: null,
      queuedAt: null,
      queueSeq: null,
      admittedAt: null,
      sinceSeq: run.sinceSeq,
    };
    this.launching.add(run.id);
    try {
      let baselineSeq: number | null = pending.baselineSeq ?? null;
      if (baselineSeq === null) {
        try {
          const latest = await this.bb.sdk.threads.events.list({
            threadId: run.threadId,
            order: "desc",
            limit: "1",
          });
          baselineSeq = latest[0]?.seq ?? 0;
        } catch {
          baselineSeq = null;
        }
      }

      // Persist the dispatch boundary and sending phase BEFORE unarchive/send so crash recovery never blindly replays.
      run.pendingResume = {
        ...pending,
        attemptId: pending.attemptId ?? randomUUID(),
        baselineSeq,
        phase: "sending",
      };
      run.sinceSeq = baselineSeq;
      run.status = "starting";
      run.lifecycleRevision += 1;
      this.save(run);

      await this.bb.sdk.threads.unarchive({ threadId: run.threadId });
      const sent = await this.bb.sdk.threads.send({
        threadId: run.threadId,
        mode: "auto",
        input: [{ type: "text", text: resumeMessage(pending.previous, pending.message ?? undefined), mentions: [] }],
      });

      this.applyResumeDelivered(
        run,
        sent as { delivery?: string; queuedMessage?: { id?: string } } | undefined,
        baselineSeq,
      );
      return this.get(run.id);
    } catch (cause) {
      Object.assign(run, before, {
        awaitingDispatch: null,
        awaitingDispatchKind: null,
        cleanupPending: true,
        lifecycleRevision: run.lifecycleRevision + 1,
      });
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
    } catch (cause) {
      if (!isNotFoundError(cause)) throw cause;
    } finally {
      try {
        await this.bb.sdk.threads.stop({ threadId: run.threadId });
      } catch (cause) {
        if (!isNotFoundError(cause)) throw cause;
      }
    }
    run.cleanupPending = false;
    this.save(run);
  }

  private queue(run: Run, text: string) {
    run.notifications.push(text);
    this.save(run);
  }

  /**
   * Resolves a live notification target by checking `ownerThreadId` first, then
   * walking up the parent chain to `rootThreadId` if an intermediate owner was archived.
   */
  private async resolveNotificationTarget(run: Run): Promise<string | null> {
    const visited = new Set<string>();
    let candidate: string | null = run.ownerThreadId;
    while (candidate && !visited.has(candidate)) {
      visited.add(candidate);
      const state = await this.checkThreadLiveness(candidate);
      if (state === "alive") return candidate;
      if (state === "transient") throw new Error(`Transient error checking notification target ${candidate}.`);
      const parentRun = this.byThread(candidate);
      candidate = parentRun ? parentRun.ownerThreadId : candidate !== run.rootThreadId ? run.rootThreadId : null;
    }
    return null;
  }

  private async notify(run: Run) {
    while (run.notifications.length) {
      const targetThreadId = await this.resolveNotificationTarget(run);
      if (!targetThreadId) {
        run.notifications = [];
        this.save(run);
        return;
      }
      await this.bb.sdk.threads.send({
        threadId: targetThreadId,
        mode: "auto",
        input: [{ type: "text", text: run.notifications[0]!, mentions: [] }],
      });
      run.notifications.shift();
      this.save(run);
    }
  }

  private async hasTurnStartedAfter(threadId: string, afterSeq: number | null): Promise<boolean | null> {
    if (afterSeq === null) return null;
    try {
      const rows = await this.bb.sdk.threads.events.list({
        threadId,
        types: ["turn/started"],
        order: "desc",
        limit: "10",
        ...(afterSeq > 0 ? { afterSeq: String(afterSeq) } : {}),
      });
      return rows.some(row => {
        const data = row.data && typeof row.data === "object" ? (row.data as Record<string, unknown>) : {};
        return !data.parentToolCallId;
      });
    } catch {
      return null;
    }
  }

  private async harvest(run: Run, fallbackText?: string | null): Promise<Harvest> {
    if (!run.threadId) {
      return { selection: selectFinalOnly(fallbackText ?? run.output ?? null, run.task), latestTurn: null };
    }
    let transcriptReadSucceeded = false;
    try {
      const window = await readRecentTurns(this.bb.sdk, run.threadId, run.sinceSeq);
      transcriptReadSucceeded = true;
      const latestTurn = window.turns[0] ?? window.partialNewestTurn ?? null;
      if (latestTurn) {
        return { selection: selectOutput(window, run.task), latestTurn };
      }
    } catch (cause) {
      this.bb.log.warn(`Subagent transcript read: ${String(cause)}`);
    }

    // For a resumed dispatch with a known boundary, an empty transcript window means no new output arrived —
    // do not fall back to unscoped `threads.output`, which still holds the previous dispatch's report.
    if (transcriptReadSucceeded && run.sinceSeq !== null && run.sinceSeq > 0) {
      return { selection: selectFinalOnly("", run.task), latestTurn: null };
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
        if (isHousekeepingQueueRow(this.bb.pluginId, row)) return false;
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

  /** Checks whether the exact BB queued-message row in `run.awaitingDispatch` is still queued. */
  private async awaitingDispatchStillQueued(
    run: Run,
    thread: { status: string; queuedMessageCount?: number },
  ): Promise<boolean> {
    if (!run.awaitingDispatch || !run.threadId) return false;
    try {
      const rows = await this.bb.sdk.threads.queue.list({ threadId: run.threadId });
      return rows.some(row => row.id === run.awaitingDispatch);
    } catch {
      return thread.status === "idle" && Boolean(thread.queuedMessageCount && thread.queuedMessageCount > 0);
    }
  }

  private async awaitContinuation(
    run: Run,
    harvest: Harvest,
    thread: { status: string; environmentId: string | null; queuedMessageCount?: number },
  ): Promise<boolean> {
    if (!run.threadId) return false;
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
    run.lifecycleRevision += 1;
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
    run.lifecycleRevision += 1;
    run.statusSummary = "Asked the worker to restate its report.";
    run.summaryUpdatedAt = Date.now();
    this.save(run);
    try {
      const sent = await this.bb.sdk.threads.send({
        threadId: run.threadId,
        mode: "auto",
        input: [{ type: "text", text: RESTATEMENT_PROMPT, mentions: [] }],
      });
      if (sent && typeof sent === "object" && "delivery" in sent && sent.delivery === "queued" && sent.queuedMessage?.id) {
        run.awaitingDispatch = sent.queuedMessage.id;
        run.awaitingDispatchKind = "restatement";
        run.lifecycleRevision += 1;
        this.save(run);
      }
    } catch (cause) {
      this.bb.log.warn(`Subagent restatement send: ${String(cause)}`);
      await this.finish(run, "completed", null, harvest);
    }
  }

  private cancelQueuedChildrenInTx(ownerThreadId: string): number {
    const children = this.query(
      "json_extract(data, '$.ownerThreadId') = ? AND json_extract(data, '$.control') = 'agent' AND json_extract(data, '$.status') = 'queued'",
      [ownerThreadId],
    );
    for (const child of children) {
      this.cancelQueuedInPlace(child, "Owner subagent ended before this run started.", { publish: false });
    }
    return children.length;
  }

  private async finish(
    run: Run,
    targetStatus: SettledStatus,
    error: string | null = null,
    preHarvest?: Harvest,
    fallbackText?: string | null,
  ) {
    // Hold the working slot in a recoverable `settling` phase until harvest, child cancellation, and notification commit atomically.
    run.settling = { targetStatus, error };
    run.graceDeadline = null;
    run.notices = [];
    run.lifecycleRevision += 1;
    this.save(run);

    let harvest = preHarvest;
    try {
      if (targetStatus !== "completed" && run.threadId) {
        try {
          await this.bb.sdk.threads.stop({ threadId: run.threadId });
        } catch (cause) {
          if (!isNotFoundError(cause)) throw cause;
        }
      }
      if (!harvest) {
        harvest = await this.harvest(run, fallbackText);
      }
      this.applyHarvest(run, harvest);
      const excerpt = harvest.selection.text || run.outputWarning || error || "";
      run.statusSummary = await this.summarize(run, excerpt);
      run.summaryFingerprint = outputFingerprint(excerpt);
      run.summaryUpdatedAt = Date.now();
    } catch (cause) {
      this.bb.log.warn(`Subagent finish harvest: ${String(cause)}`);
    }

    // Atomically cancel queued children, commit terminal state + completion notification, and release the slot.
    this.db
      .transaction(() => {
        const cancelledChildren = run.threadId ? this.cancelQueuedChildrenInTx(run.threadId) : 0;
        if (cancelledChildren > 0) {
          const note = `${cancelledChildren} queued subagent${cancelledChildren === 1 ? "" : "s"} it created ${
            cancelledChildren === 1 ? "was" : "were"
          } cancelled; resume ${cancelledChildren === 1 ? "it" : "them"} with subagent_resume.`;
          run.outputWarning = run.outputWarning ? `${run.outputWarning} ${note}` : note;
        }
        run.status = targetStatus;
        run.error = error;
        run.settling = null;
        run.cleanupPending = Boolean(run.threadId);
        run.continuation = null;
        run.awaitingDispatch = null;
        run.awaitingDispatchKind = null;
        run.pendingResume = null;
        run.queuedAt = null;
        run.queueSeq = null;
        run.lifecycleRevision += 1;
        run.notifications.push(completionEnvelope(run));
        this.save(run, { publish: false });
      })
      .immediate();
    this.publishRunsChanged([run]);

    await this.cleanup(run);
    this.scheduleDrain(run.rootThreadId);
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

  /** Settles a worker found idle unless it is still awaiting dispatch or continuing on its own. */
  private async settleIdle(
    run: Run,
    lastAssistantText?: string | null,
    options?: { fromEvent?: boolean; skipQuiet?: boolean; retry?: number },
  ): Promise<void> {
    if (!run.threadId) return;

    if (!options?.skipQuiet && this.quietMs > 0) {
      if (options?.fromEvent) {
        await new Promise<void>(resolve => setTimeout(resolve, this.quietMs));
        if (this.disposed) return;
        const fresh = this.get(run.id);
        if (fresh.control !== "agent" || !isWorking(fresh) || fresh.settling || !fresh.threadId) return;
        run = fresh;
      } else {
        const now = Date.now();
        const firstSeen = this.idleFirstSeen.get(run.id);
        if (firstSeen === undefined) {
          this.idleFirstSeen.set(run.id, now);
          return;
        }
        if (now - firstSeen < this.quietMs) return;
      }
    }

    const threadId = run.threadId;
    if (!threadId) return;
    const thread = await this.bb.sdk.threads.get({ threadId });
    if (thread.status !== "idle") {
      this.idleFirstSeen.delete(run.id);
      return;
    }

    if (await this.awaitingDispatchStillQueued(run, thread)) {
      this.idleFirstSeen.delete(run.id);
      return;
    }

    const harvest = await this.harvest(run, lastAssistantText);
    if (await this.awaitContinuation(run, harvest, thread)) {
      this.idleFirstSeen.delete(run.id);
      return;
    }

    // Re-check thread liveness and turn watermark after inspecting the queue so a newly started turn is never archived.
    const threadAfter = await this.bb.sdk.threads.get({ threadId });
    if (threadAfter.status !== "idle") {
      this.idleFirstSeen.delete(run.id);
      return;
    }
    const watermark = harvest.latestTurn?.maxSeq ?? null;
    if (watermark !== null) {
      const newerTurn = await this.hasTurnStartedAfter(threadId, watermark);
      if (newerTurn === true) {
        this.idleFirstSeen.delete(run.id);
        if ((options?.retry ?? 0) < 1) {
          await this.settleIdle(this.get(run.id), undefined, { skipQuiet: true, retry: (options?.retry ?? 0) + 1 });
        }
        return;
      }
    }

    this.idleFirstSeen.delete(run.id);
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
      if (run.control !== "agent" || !isWorking(run) || run.settling) return;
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
        run.queueSeq = null;
        run.admittedAt = null;
      }
      run.control = "user";
      run.settling = null;
      run.deadline = null;
      run.graceDeadline = null;
      run.notices = [];
      run.continuation = null;
      run.awaitingDispatch = null;
      run.awaitingDispatchKind = null;
      run.cleanupPending = false;
      run.lifecycleRevision += 1;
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

    // Finish any settlement interrupted by a crash before releasing the slot.
    if (run.settling && run.control === "agent") {
      await this.finish(run, run.settling.targetStatus, run.settling.error);
      return;
    }

    if (!run.threadId) {
      if (run.status !== "starting") {
        if (run.notifications.length > 0) await this.notify(run);
        return;
      }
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
            run.lifecycleRevision += 1;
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
          run.lifecycleRevision += 1;
          run.statusSummary = "Re-queued after interruption before worker attached.";
          run.summaryUpdatedAt = Date.now();
          this.save(run);
          this.scheduleDrain(run.rootThreadId);
          return;
        }
        run.status = "failed";
        run.error = "Interrupted before the worker thread was attached.";
        run.queuedAt = null;
        run.queueSeq = null;
        run.lifecycleRevision += 1;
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

    let child;
    try {
      child = await this.bb.sdk.threads.get({ threadId: run.threadId });
    } catch (cause) {
      if (isNotFoundError(cause)) {
        run.status = "failed";
        run.error = "Worker thread deleted.";
        run.cleanupPending = false;
        run.settling = null;
        run.awaitingDispatch = null;
        run.awaitingDispatchKind = null;
        run.pendingResume = null;
        run.lifecycleRevision += 1;
        run.statusSummary = extractOneSentenceSummary(run.error, run.title);
        run.summaryUpdatedAt = Date.now();
        this.queue(run, `Subagent ${JSON.stringify(run.title)} (${run.id}) failed: worker thread deleted.`);
        this.scheduleDrain(run.rootThreadId);
        await this.notify(run);
        return;
      }
      throw cause;
    }

    if (child.deletedAt) {
      run.status = "failed";
      run.error = "Worker thread deleted.";
      run.cleanupPending = false;
      run.settling = null;
      run.awaitingDispatch = null;
      run.awaitingDispatchKind = null;
      run.pendingResume = null;
      run.lifecycleRevision += 1;
      run.statusSummary = extractOneSentenceSummary(run.error, run.title);
      run.summaryUpdatedAt = Date.now();
      this.queue(run, `Subagent ${JSON.stringify(run.title)} (${run.id}) failed: worker thread deleted.`);
      this.scheduleDrain(run.rootThreadId);
      await this.notify(run);
      return;
    }

    // Recover a crash mid-resume while `pendingResume` is still set, without replaying an already-delivered send.
    if (run.status === "starting" && run.pendingResume) {
      const pending = run.pendingResume;
      if (pending.phase === "queued" || child.archivedAt) {
        await this.deliverResumeLocked(run, { inline: false });
        return;
      }
      // phase === "sending": check queue first, then whether a new turn started after baselineSeq.
      let matchingQueueRow: { id: string } | undefined;
      try {
        const rows = await this.bb.sdk.threads.queue.list({ threadId: run.threadId });
        matchingQueueRow = rows.find(row => !isHousekeepingQueueRow(this.bb.pluginId, row));
      } catch {
        matchingQueueRow = undefined;
      }
      if (matchingQueueRow) {
        this.applyResumeDelivered(run, { delivery: "queued", queuedMessage: matchingQueueRow }, pending.baselineSeq);
        return;
      }
      const turnStarted = await this.hasTurnStartedAfter(run.threadId, pending.baselineSeq);
      if (turnStarted === true || child.status === "active" || child.status === "starting") {
        this.applyResumeDelivered(run, { delivery: "sent" }, pending.baselineSeq);
        // Fall through so an already-completed resumed turn settles immediately.
      } else {
        // Delivery is ambiguous and BB cannot deduplicate; fail loudly instead of replaying instructions.
        await this.finish(
          run,
          "failed",
          "Interrupted while delivering resume; inspect the transcript before calling subagent_resume again.",
        );
        return;
      }
    }

    if (child.archivedAt) {
      await this.finish(run, "killed", "Worker archived before completion.");
      return;
    }

    // While BB holds the exact message in `awaitingDispatch`, wait; if it vanished with no turn started, handle cancellation.
    if (run.awaitingDispatch) {
      const stillQueued = await this.awaitingDispatchStillQueued(run, child);
      if (stillQueued) return;
      const kind = run.awaitingDispatchKind ?? (run.resumeCount > 0 ? "resume" : "start");
      run.awaitingDispatch = null;
      run.awaitingDispatchKind = null;
      if (child.status === "idle") {
        const started = await this.hasTurnStartedAfter(run.threadId, run.sinceSeq);
        if (started === false) {
          run.lifecycleRevision += 1;
          this.save(run);
          if (kind === "restatement") {
            await this.settleIdle(run, undefined, { skipQuiet: true });
          } else {
            await this.finish(
              run,
              "killed",
              kind === "resume"
                ? "Queued resume message was cancelled before the worker ran."
                : "Queued start message was cancelled before the worker ran.",
            );
          }
          return;
        }
      }
      if (run.status === "starting") {
        this.startClock(run);
        run.lifecycleRevision += 1;
      }
      this.save(run);
    }

    if (run.status === "starting") {
      if (child.status === "pending") return;
      this.startClock(run);
      run.lifecycleRevision += 1;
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
    this.idleFirstSeen.delete(run.id);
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
      run.lifecycleRevision += 1;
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

      // If an ancestor resumes a child whose original owner is archived/settled, deliver results to the resuming ancestor.
      if (caller !== run.ownerThreadId) {
        const ownerState = await this.checkThreadLiveness(run.ownerThreadId);
        const ownerRun = this.byThread(run.ownerThreadId);
        if (ownerState === "gone" || (ownerRun && !isWorking(ownerRun))) {
          run.ownerThreadId = caller;
        }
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
        run.queuedAt = now;
        run.queueSeq = null;
        run.admittedAt = null;
        run.deadline = null;
        run.graceDeadline = null;
        run.notices = [];
        run.timeoutMs = timeoutMs;
        run.error = null;
        run.cleanupPending = false;
        run.pendingResume = null;
        run.settling = null;
        run.awaitingDispatch = null;
        run.awaitingDispatchKind = null;
        run.spawnAttempts = 0;
        run.sinceSeq = 0;
        run.outputCheck = null;
        run.outputWarning = null;
        run.continuation = null;
        run.restatementRequested = false;
        run.summaryFingerprint = null;
        run.lifecycleRevision += 1;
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

      let child;
      try {
        child = await this.bb.sdk.threads.get({ threadId: run.threadId });
      } catch (cause) {
        if (isNotFoundError(cause)) throw new Error("The worker thread was deleted; it cannot be resumed.");
        throw cause;
      }
      if (child.deletedAt) throw new Error("The worker thread was deleted; it cannot be resumed.");

      const previous = run.status;
      run.pendingResume = {
        previous,
        message: input.message ?? null,
        attemptId: randomUUID(),
        baselineSeq: null,
        phase: "queued",
      };
      run.status = "queued";
      run.queuedAt = now;
      run.queueSeq = null;
      run.admittedAt = null;
      run.deadline = null;
      run.graceDeadline = null;
      run.notices = [];
      run.timeoutMs = timeoutMs;
      run.lifecycleRevision += 1;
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
    const missingModel = this.query("json_extract(data, '$.model') IS NULL", [], 100);
    await mapWithConcurrency(missingModel, RECONCILE_CONCURRENCY, async run => {
      if (this.disposed || this.launching.has(run.id)) return;
      await this.serial(run.id, () => this.hydrateExecution(this.get(run.id))).catch(cause =>
        this.bb.log.warn(`Subagent ${run.id}: ${String(cause)}`),
      );
    });

    const activeAndPending = this.query(
      `(json_extract(data, '$.control') = 'agent' AND (json_extract(data, '$.status') IN (${WORKING_SQL}) OR json_extract(data, '$.cleanupPending') = 1 OR json_extract(data, '$.settling') IS NOT NULL)) OR json_array_length(data, '$.notifications') > 0`,
    );
    this.reindex(activeAndPending);

    // Skip in-flight launches BEFORE awaiting `serial(run.id)` so a slow spawn never blocks other roots.
    const candidates = activeAndPending.filter(
      run =>
        !this.launching.has(run.id) &&
        ((run.control === "agent" && (isWorking(run) || run.cleanupPending || Boolean(run.settling))) ||
          run.notifications.length > 0),
    );
    await mapWithConcurrency(candidates, RECONCILE_CONCURRENCY, async run => {
      if (this.disposed || this.launching.has(run.id)) return;
      await this.serial(run.id, () => this.reconcileOne(this.get(run.id))).catch(cause =>
        this.bb.log.warn(`Subagent ${run.id}: ${String(cause)}`),
      );
    });

    if (!this.disposed) {
      await this.drainAll().catch(cause => this.bb.log.warn(`Subagent queue drain: ${String(cause)}`));
    }
  }

  async dispose() {
    this.disposed = true;
    this.pendingDrains.clear();
    this.idleFirstSeen.clear();
    await this.summaries.dispose();
    await Promise.allSettled(this.locks.values());
  }
}

export { compareQueueOrder };
