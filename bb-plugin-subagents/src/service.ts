import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import {
  batchInput,
  batchSchema,
  batchSummarySchema,
  createInput,
  settledStatusSchema,
  runSchema,
  type Batch,
  type BatchSummary,
  type LaunchTarget,
  type resumeInput,
  type Run,
  type RunWorkspace,
} from "./contracts.ts";
import {
  isPathInside,
  matchModel,
  normalizeDirectoryPath,
  reconcilePermission,
  reconcileServiceTier,
  resolveProviderRef,
  resolveReasoning,
  routeFromModelId,
  validateWorkspaceInput,
  type CatalogModelEntry,
  type PermissionMode,
  type ProviderSummary,
} from "./execution.ts";
import {
  batchEnvelope,
  boundOutput,
  completionEnvelope,
  OUTPUT_LIMIT,
  selectFinalOnly,
  selectOutput,
  type OutputSelection,
} from "./output.ts";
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
const DEFAULT_WORKTREE_RETENTION_HOURS = 24;
const RECONCILE_CONCURRENCY = 4;
const BATCH_STATUS_EXCERPT_LIMIT = 2_000;
const WOUND_DOWN = "Time limit reached; the worker wrapped up when asked but reported the task incomplete.";
const RESTATEMENT_PROMPT =
  "Your last reply was empty or unreadable, so your owner received no report. Reply now with your complete final report as a single message, and call no tools after it.";
const isWorking = (run: Run) => (WORKING as readonly string[]).includes(run.status);

const batchTerminal = (run: Run): boolean =>
  run.control !== "agent" ||
  (settledStatusSchema.safeParse(run.status).success && !run.settling && !run.pendingResume);

interface SettingsValue {
  maxDepth: number;
  maxConcurrent: number;
  defaultTimeout: number;
  localSummariesOnly?: boolean;
  worktreeRetentionHours?: number;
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

interface ResolvedExecution {
  providerId: string;
  model: string | undefined;
  reasoningLevel: string | undefined;
  permissionMode: PermissionMode;
  serviceTier: string | null;
  requestedModel: string | null;
  notes: string[];
}

interface ResolvedWorkspace {
  target: LaunchTarget;
  workspace: RunWorkspace;
  warnings: string[];
}

export interface CreateResult {
  run: Run;
  warnings: string[];
}

export interface BatchCreateResult {
  batch: BatchSummary;
  runs: Run[];
  warnings: string[];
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

const isPluginHeld = (heldBy: unknown): boolean =>
  typeof heldBy === "string" && heldBy.startsWith("plugin:");

const batchMemberOutcomeFor = (
  run: Run,
): "completed" | "failed" | "timed-out" | "killed" | "detached" => {
  if (run.control !== "agent") return "detached";
  if (run.status === "completed") return "completed";
  if (run.status === "failed") return "failed";
  if (run.status === "timed-out") return "timed-out";
  return "killed";
};

function spawnEnvironmentFor(target: LaunchTarget) {
  switch (target.type) {
    case "reuse":
      return { type: "reuse" as const, environmentId: target.environmentId };
    case "directory":
      return {
        type: "host" as const,
        hostId: target.hostId,
        workspace: { type: "unmanaged" as const, path: target.path },
      };
    case "worktree":
      return {
        type: "host" as const,
        hostId: target.hostId,
        workspace: {
          type: "managed-worktree" as const,
          baseBranch: { kind: "named" as const, name: target.baseBranch },
        },
      };
  }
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
      "CREATE TABLE batches (id TEXT PRIMARY KEY, data TEXT NOT NULL)",
      "CREATE INDEX batches_owner ON batches(json_extract(data, '$.ownerThreadId'))",
      "CREATE INDEX batches_root ON batches(json_extract(data, '$.rootThreadId'))",
      "CREATE INDEX batches_state ON batches(json_extract(data, '$.state'))",
      "CREATE INDEX runs_batch ON runs(json_extract(data, '$.batchId'))",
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

  private queryBatches(where: string, args: unknown[] = [], limit?: number): Batch[] {
    return (
      this.db
        .prepare(`SELECT data FROM batches WHERE ${where} ORDER BY rowid DESC${limit ? ` LIMIT ${limit}` : ""}`)
        .all(...args) as { data: string }[]
    ).map(row => batchSchema.parse(JSON.parse(row.data)));
  }

  get(id: string): Run {
    const row = this.db.prepare("SELECT data FROM runs WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) throw new Error("Subagent run not found.");
    return runSchema.parse(JSON.parse(row.data));
  }

  getBatch(id: string): Batch {
    const row = this.db.prepare("SELECT data FROM batches WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) throw new Error("Subagent batch not found.");
    return batchSchema.parse(JSON.parse(row.data));
  }

  private getBatchOrNull(id: string): Batch | null {
    const row = this.db.prepare("SELECT data FROM batches WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? batchSchema.parse(JSON.parse(row.data)) : null;
  }

  private saveBatch(batch: Batch, options?: { publish?: boolean }) {
    this.db
      .prepare("INSERT INTO batches (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(batch.id, JSON.stringify(batch));
    if (options?.publish !== false) {
      this.publishRunsChanged([batch]);
    }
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
   * to 100 settled runs newest-first, with root-wide `queuePosition` and batch
   * summaries attached.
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

    const openOrReadyBatches = this.queryBatches(
      `(json_extract(data, '$.rootThreadId') = ? OR json_extract(data, '$.ownerThreadId') = ? OR json_extract(data, '$.deliveredTo') = ?)
         AND json_extract(data, '$.state') IN ('open', 'ready')`,
      [threadId, threadId, threadId],
    );
    const closedBatches = this.queryBatches(
      `(json_extract(data, '$.rootThreadId') = ? OR json_extract(data, '$.ownerThreadId') = ? OR json_extract(data, '$.deliveredTo') = ?)
         AND json_extract(data, '$.state') NOT IN ('open', 'ready')`,
      [threadId, threadId, threadId],
      200,
    );
    const batches: BatchSummary[] = [...openOrReadyBatches, ...closedBatches].map(batch => {
      const members = batch.memberIds
        .map(memberId => {
          try {
            const member = this.get(memberId);
            return {
              id: member.id,
              threadId: member.threadId,
              status: member.status,
              control: member.control,
            };
          } catch {
            return null;
          }
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      return batchSummarySchema.parse({ ...batch, members });
    });

    return { runs, batches };
  }

  private async hydrateExecution(run: Run): Promise<Run> {
    const updatedSummary = run.statusSummary
      ? run.statusSummary
      : extractOneSentenceSummary(run.output || run.error || run.task, run.title);
    // Once a run with `launch` has its provider and model set, a null `reasoningLevel` was intentionally omitted.
    if (
      (run.providerId && run.model && run.reasoningLevel) ||
      (run.launch !== null && run.providerId && run.model)
    ) {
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
      let candidateProviderId: string | null = null;
      try {
        const thread = await this.bb.sdk.threads.get({ threadId: candidateId });
        candidateProviderId = thread?.providerId ?? null;
        if (!providerId && candidateProviderId) providerId = candidateProviderId;
      } catch {
        // Try next candidate thread.
      }
      // Never copy model or reasoning defaults from a thread using a different provider (or when target provider is known and candidate's provider is unknown).
      if (providerId && candidateId !== run.threadId && candidateProviderId !== providerId) {
        continue;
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

  private owns(caller: string, owned: Pick<Run, "ownerThreadId">): boolean {
    let owner = owned.ownerThreadId;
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

  private summarizeStatusRow(run: Run, positions: ReadonlyMap<string, number>) {
    return {
      id: run.id,
      title: run.title,
      status: run.status,
      control: run.control,
      threadId: run.threadId,
      depth: run.depth,
      providerId: run.providerId,
      model: run.model,
      reasoningLevel: run.reasoningLevel,
      batchId: run.batchId,
      createdAt: run.createdAt,
      queuedAt: run.queuedAt,
      admittedAt: run.admittedAt,
      queuePosition: positions.get(run.id) ?? null,
      workspace: {
        mode: run.workspace.mode,
        path: run.workspace.path ?? run.workspace.requestedPath,
        branchName: run.workspace.branchName,
        released: run.workspace.releasedAt !== null,
      },
      error: run.error,
      outputWarning: run.outputWarning,
      statusSummary: run.statusSummary,
    };
  }

  status(caller: string, options?: string | { id?: string; batch?: string }) {
    const id = typeof options === "string" ? options : options?.id;
    const batchId = typeof options === "object" ? options?.batch : undefined;

    if (id) {
      const run = this.get(id);
      if (!this.owns(caller, run)) throw new Error("This subagent belongs to another thread.");
      return [{ ...run, queuePosition: this.queuePositionFor(run) }];
    }

    if (batchId) {
      const batch = this.getBatch(batchId);
      if (!this.owns(caller, batch)) throw new Error("This subagent batch belongs to another thread.");
      const members = batch.memberIds.map(memberId => this.get(memberId));
      const positions = this.queuePositionsForRoot(batch.rootThreadId);
      const counts = {
        total: members.length,
        working: 0,
        queued: 0,
        completed: 0,
        failed: 0,
        timedOut: 0,
        killed: 0,
        detached: 0,
      };
      if (batch.state !== "open" && batch.memberOutcomes) {
        for (const memberId of batch.memberIds) {
          const outcome = batch.memberOutcomes[memberId];
          if (outcome === "detached") counts.detached += 1;
          else if (outcome === "completed") counts.completed += 1;
          else if (outcome === "failed") counts.failed += 1;
          else if (outcome === "timed-out") counts.timedOut += 1;
          else if (outcome === "killed") counts.killed += 1;
        }
      } else {
        for (const member of members) {
          if (member.control !== "agent") counts.detached += 1;
          else if (isWorking(member)) counts.working += 1;
          else if (member.status === "queued") counts.queued += 1;
          else if (member.status === "completed") counts.completed += 1;
          else if (member.status === "failed") counts.failed += 1;
          else if (member.status === "timed-out") counts.timedOut += 1;
          else counts.killed += 1;
        }
      }
      return {
        batch: {
          id: batch.id,
          title: batch.title,
          state: batch.state,
          counts,
          createdAt: batch.createdAt,
          readyAt: batch.readyAt,
          deliveredAt: batch.deliveredAt,
        },
        runs: members.map(member => ({
          ...this.summarizeStatusRow(member, positions),
          batchIndex: member.batchIndex,
          outputExcerpt: member.output.slice(0, BATCH_STATUS_EXCERPT_LIMIT),
        })),
      };
    }

    const root = this.byThread(caller)?.rootThreadId ?? caller;
    const positions = this.queuePositionsForRoot(root);
    const runs = this.query("json_extract(data, '$.rootThreadId') = ?", [root])
      .filter(run => this.owns(caller, run))
      .slice(0, 100);
    return runs.map(run => this.summarizeStatusRow(run, positions));
  }

  /**
   * Resolves provider, canonical model, forgiving reasoning level, never-raise
   * permission mode, and compatible service tier upfront before queueing.
   */
  private async resolveExecution(
    owner: { projectId: string; environmentId: string; providerId: string },
    defaults: {
      model?: string;
      reasoningLevel?: string;
      permissionMode: string;
      serviceTier?: string | null;
    },
    input: Pick<z.infer<typeof createInput>, "provider" | "model" | "reasoningLevel">,
  ): Promise<ResolvedExecution> {
    const notes: string[] = [];
    const inheritedPermission: PermissionMode =
      defaults.permissionMode === "accept-edits" || defaults.permissionMode === "auto" || defaults.permissionMode === "full"
        ? defaults.permissionMode
        : "accept-edits";

    let targetProviderId = owner.providerId;
    let targetProvider: ProviderSummary | undefined;
    let availableProviders: ProviderSummary[] | null = null;

    const loadProviders = async (): Promise<ProviderSummary[]> => {
      if (availableProviders) return availableProviders;
      try {
        availableProviders = (await this.bb.sdk.providers.list({
          environmentId: owner.environmentId,
        })) as unknown as ProviderSummary[];
      } catch {
        availableProviders = [];
      }
      return availableProviders;
    };

    const requestedProvider = input.provider?.trim();
    const explicitlySameProvider =
      requestedProvider !== undefined && requestedProvider.toLowerCase() === owner.providerId.toLowerCase();

    if (requestedProvider && !explicitlySameProvider) {
      const providers = await loadProviders();
      const resolved = resolveProviderRef(providers, requestedProvider);
      if (!resolved.ok) throw new Error(resolved.error);
      targetProviderId = resolved.provider.id;
      targetProvider = resolved.provider;
    }

    const sameProvider = targetProviderId === owner.providerId;
    const needsCatalog = !sameProvider || Boolean(input.model) || Boolean(input.reasoningLevel);

    // On same-provider calls where a model changed, also try reading provider info (best effort) for serviceTier/reasoning checks.
    if (sameProvider && (input.model || input.reasoningLevel)) {
      const providers = await loadProviders();
      targetProvider = providers.find(p => p.id === targetProviderId);
    }

    let catalog:
      | {
          modelLoadError: { code?: string; detail?: string | null; message?: string } | string | null;
          models: CatalogModelEntry[];
          selectedOnlyModels: CatalogModelEntry[];
          permissionCeiling?: string | null;
        }
      | null = null;

    const fetchCatalog = async (preferCached: boolean) => {
      try {
        const res = (await this.bb.sdk.providers.models({
          environmentId: owner.environmentId,
          providerId: targetProviderId,
          ...(preferCached ? { preferCached: true } : {}),
          ...(sameProvider && defaults.model ? { selectedModel: defaults.model } : {}),
        } as Parameters<BbPluginApi["sdk"]["providers"]["models"]>[0])) as unknown as {
          modelLoadError: { code?: string; detail?: string | null; message?: string } | string | null;
          models?: CatalogModelEntry[];
          selectedOnlyModels?: CatalogModelEntry[];
          permissionCeiling?: string | null;
        };
        return {
          modelLoadError: res.modelLoadError ?? null,
          models: res.models ?? [],
          selectedOnlyModels: res.selectedOnlyModels ?? [],
          permissionCeiling: res.permissionCeiling ?? null,
        };
      } catch (cause) {
        this.bb.log.warn(`Subagent model catalog (${targetProviderId}): ${String(cause)}`);
        return {
          modelLoadError: { code: "failed", detail: String(cause) },
          models: [],
          selectedOnlyModels: [],
          permissionCeiling: null,
        };
      }
    };

    if (needsCatalog) {
      catalog = await fetchCatalog(true);
    }

    // Handle cross-provider catalog load failures (both returned `modelLoadError` and thrown RPC errors) uniformly.
    if (!sameProvider && catalog && catalog.modelLoadError !== null) {
      const errObj =
        typeof catalog.modelLoadError === "object"
          ? catalog.modelLoadError
          : { code: "failed", detail: String(catalog.modelLoadError) };
      const code = errObj.code ?? "failed";
      const detail = errObj.detail ?? errObj.message ?? code;
      if (code === "auth_required" || code === "missing_executable" || code === "provider_unavailable") {
        throw new Error(`Provider ${targetProviderId} cannot run (${code}): ${detail}`);
      }
      if (!input.model) {
        throw new Error(`Provider ${targetProviderId} catalog unavailable (${code}): ${detail}`);
      }
      notes.push(`Model "${input.model}" not verified: ${targetProviderId} catalog unavailable (${code}).`);
      catalog = null;
    }

    // Determine route affinity for tie-breaking model matches.
    let projectDefaultModel: string | undefined;
    let projectDefaultProvider: string | undefined;
    if (!sameProvider) {
      try {
        const projectDefaults = await this.bb.sdk.projects.defaultExecutionOptions({ projectId: owner.projectId });
        if (projectDefaults) {
          projectDefaultProvider = projectDefaults.providerId ?? undefined;
          projectDefaultModel = projectDefaults.model ?? undefined;
        }
      } catch {
        // Optional hint; fall back to catalog default.
      }
    }
    const affinityRoute = sameProvider
      ? routeFromModelId(defaults.model)
      : projectDefaultProvider === targetProviderId
        ? routeFromModelId(projectDefaultModel)
        : null;

    let selectedModel: string | undefined;
    let selectedEntry: CatalogModelEntry | undefined;
    const requestedModel = input.model ?? null;

    if (input.model) {
      if (catalog && catalog.modelLoadError === null) {
        let match = matchModel(catalog.models, catalog.selectedOnlyModels, input.model, { route: affinityRoute });
        if (match.kind === "none") {
          const fresh = await fetchCatalog(false);
          if (fresh && fresh.modelLoadError === null) {
            catalog = fresh;
            match = matchModel(catalog.models, catalog.selectedOnlyModels, input.model, { route: affinityRoute });
          }
        }
        if (match.kind === "match") {
          selectedEntry = match.entry;
          selectedModel = match.entry.model;
        } else if (match.kind === "ambiguous") {
          const ids = match.candidates.map(c => c.model).join(", ");
          throw new Error(`Model ${JSON.stringify(input.model)} is ambiguous in ${targetProviderId}: ${ids}. Pass the full id.`);
        } else {
          const suggestionsText =
            match.suggestions.length > 0
              ? ` Close matches: ${match.suggestions.map(s => s.model).join(", ")}.`
              : "";
          const crossHint = await this.crossProviderModelHint(
            owner.environmentId,
            targetProviderId,
            input.model,
            loadProviders,
          );
          throw new Error(
            `Model ${JSON.stringify(input.model)} is not in ${targetProviderId}'s catalog.${suggestionsText}${crossHint}`,
          );
        }
      } else {
        selectedModel = input.model;
      }
    } else if (sameProvider) {
      selectedModel = defaults.model;
      if (catalog && catalog.modelLoadError === null && selectedModel) {
        const found = [...catalog.models, ...catalog.selectedOnlyModels].find(
          c => c.id === selectedModel || c.model === selectedModel,
        );
        if (found) selectedEntry = found;
      }
    } else {
      // Cross-provider default model: project default if matching provider & in catalog, else catalog isDefault, else models[0].
      const entries = catalog?.models ?? [];
      if (projectDefaultProvider === targetProviderId && projectDefaultModel) {
        selectedEntry = [...entries, ...(catalog?.selectedOnlyModels ?? [])].find(
          c => c.id === projectDefaultModel || c.model === projectDefaultModel,
        );
      }
      if (!selectedEntry) {
        selectedEntry = entries.find(c => c.isDefault) ?? entries[0];
      }
      selectedModel = selectedEntry?.model;
    }

    const reasoning = resolveReasoning({
      entry: selectedEntry,
      provider: targetProvider,
      requested: input.reasoningLevel,
      inherited: defaults.reasoningLevel,
      providerId: targetProviderId,
      model: selectedModel,
    });
    if (reasoning.note) notes.push(reasoning.note);

    let permissionMode: PermissionMode = inheritedPermission;
    if (!sameProvider || targetProvider?.capabilities?.permissionModes || catalog?.permissionCeiling) {
      const reconciled = reconcilePermission({
        inherited: inheritedPermission,
        supported: targetProvider?.capabilities?.permissionModes,
        ceiling: catalog?.permissionCeiling,
        providerId: targetProviderId,
      });
      permissionMode = reconciled.mode;
      if (reconciled.note) notes.push(reconciled.note);
    }

    const serviceTier = reconcileServiceTier({
      inherited: defaults.serviceTier ?? null,
      provider: targetProvider,
      entry: selectedEntry,
      providerId: targetProviderId,
      model: selectedModel,
    });
    if (serviceTier.note) notes.push(serviceTier.note);

    return {
      providerId: targetProviderId,
      model: selectedModel,
      reasoningLevel: reasoning.level,
      permissionMode,
      serviceTier: serviceTier.tier,
      requestedModel: requestedModel && requestedModel !== selectedModel ? requestedModel : null,
      notes,
    };
  }

  /** Failure-path helper: checks other available providers' cached catalogs for an actionable hint. */
  private async crossProviderModelHint(
    environmentId: string,
    failedProviderId: string,
    modelQuery: string,
    loadProviders: () => Promise<ProviderSummary[]>,
  ): Promise<string> {
    const providers = await loadProviders();
    const others = providers.filter(p => p.id !== failedProviderId && p.available !== false);
    for (const other of others) {
      try {
        const res = (await this.bb.sdk.providers.models({
          environmentId,
          providerId: other.id,
          preferCached: true,
        } as Parameters<BbPluginApi["sdk"]["providers"]["models"]>[0])) as unknown as {
          modelLoadError: unknown;
          models?: CatalogModelEntry[];
          selectedOnlyModels?: CatalogModelEntry[];
        };
        if (res.modelLoadError !== null) continue;
        const match = matchModel(res.models ?? [], res.selectedOnlyModels ?? [], modelQuery, { route: null });
        if (match.kind === "match") {
          return ` ${other.id} lists ${match.entry.model}; pass provider: ${JSON.stringify(other.id)}.`;
        }
      } catch {
        // Best-effort hint only.
      }
    }
    return "";
  }

  /** Resolves and validates `directory` / `worktree` / `baseBranch` anchored on the calling thread's environment. */
  private async resolveWorkspace(
    owner: { projectId: string; environmentId: string },
    input: Pick<z.infer<typeof createInput>, "directory" | "worktree" | "baseBranch">,
  ): Promise<ResolvedWorkspace> {
    const validated = validateWorkspaceInput(input);
    if (validated.mode === "shared") {
      return {
        target: { type: "reuse", environmentId: owner.environmentId },
        workspace: {
          mode: "shared",
          requestedPath: null,
          baseBranch: null,
          hostId: null,
          environmentId: owner.environmentId,
          path: null,
          branchName: null,
          releasedAt: null,
          releasePending: false,
          retentionDeferredAt: null,
        },
        warnings: [],
      };
    }

    const anchor = (await this.bb.sdk.environments.get({
      environmentId: owner.environmentId,
    })) as unknown as {
      id: string;
      hostId: string;
      projectId: string;
      path: string | null;
      branchName: string | null;
      isGitRepo?: boolean;
      isWorktree?: boolean;
      managed?: boolean;
      status: string;
      lifecycle?: { phase?: string } | null;
      hostLifecycle?: string | null;
    };

    const envReady =
      anchor.status === "ready" &&
      (!anchor.lifecycle?.phase || anchor.lifecycle.phase === "active") &&
      (!anchor.hostLifecycle || anchor.hostLifecycle === "active");
    if (!envReady) {
      throw new Error("This thread's environment is not ready.");
    }

    const warnings: string[] = [];

    if (validated.mode === "directory") {
      // Use `hosts.directory` (which calls `fs.stat` + `realpath`) so nonexistent paths and non-directories fail
      // and symlinked ancestors resolve to the canonical path before environment matching.
      let canonicalPath = validated.path;
      const hostsDirectory = this.bb.sdk.hosts?.directory;
      if (typeof hostsDirectory === "function") {
        try {
          const dirResult = (await hostsDirectory({
            hostId: anchor.hostId,
            path: validated.path,
          })) as { directory?: string };
          if (typeof dirResult?.directory === "string" && dirResult.directory.trim()) {
            canonicalPath = dirResult.directory.replace(/[\\/]+$/, "") || dirResult.directory;
          }
        } catch (cause) {
          throw new Error(`Directory not found or unreadable on this thread's machine: ${validated.path} (${String(cause)}).`);
        }
      }

      const anchorPath = anchor.path ? anchor.path.replace(/[\\/]+$/, "") || anchor.path : null;
      if (anchorPath && canonicalPath === anchorPath) {
        warnings.push("directory is this thread's own checkout; the worker shares its files.");
        return {
          target: { type: "reuse", environmentId: owner.environmentId },
          workspace: {
            mode: "shared",
            requestedPath: canonicalPath,
            baseBranch: null,
            hostId: anchor.hostId,
            environmentId: owner.environmentId,
            path: anchor.path,
            branchName: anchor.branchName ?? null,
            releasedAt: null,
            releasePending: false,
            retentionDeferredAt: null,
          },
          warnings,
        };
      }
      if (anchorPath && isPathInside(anchorPath, canonicalPath)) {
        warnings.push("directory is inside this thread's checkout; the worker shares those files.");
      }

      type EnvSummary = {
        id: string;
        projectId: string;
        path: string | null;
        branchName: string | null;
        status: string;
        lifecycle?: { phase?: string } | null;
        heldBy?: unknown;
      };
      const isReusable = (env: EnvSummary) =>
        env.status === "ready" &&
        (!env.lifecycle?.phase || env.lifecycle.phase === "active") &&
        !isPluginHeld(env.heldBy);

      const sameProject = (await this.bb.sdk.environments.list({
        projectId: owner.projectId,
        hostId: anchor.hostId,
        path: canonicalPath,
        limit: 20,
      } as Parameters<BbPluginApi["sdk"]["environments"]["list"]>[0])) as unknown as EnvSummary[];
      const matched = sameProject.find(isReusable);

      if (matched) {
        return {
          target: { type: "reuse", environmentId: matched.id },
          workspace: {
            mode: "directory",
            requestedPath: canonicalPath,
            baseBranch: null,
            hostId: anchor.hostId,
            environmentId: matched.id,
            path: matched.path ?? canonicalPath,
            branchName: matched.branchName ?? null,
            releasedAt: null,
            releasePending: false,
            retentionDeferredAt: null,
          },
          warnings,
        };
      }

      const anyProject = (await this.bb.sdk.environments.list({
        hostId: anchor.hostId,
        path: canonicalPath,
        limit: 20,
      } as Parameters<BbPluginApi["sdk"]["environments"]["list"]>[0])) as unknown as EnvSummary[];
      if (
        anyProject.some(
          env =>
            env.projectId !== owner.projectId &&
            (!env.lifecycle?.phase || env.lifecycle.phase === "active"),
        )
      ) {
        throw new Error(
          "That directory belongs to another project's environment; subagents stay in this thread's project.",
        );
      }
      if (sameProject.some(env => (!env.lifecycle?.phase || env.lifecycle.phase === "active") && isPluginHeld(env.heldBy))) {
        throw new Error("That directory is currently held by another plugin environment and cannot be reused.");
      }

      return {
        target: { type: "directory", hostId: anchor.hostId, path: canonicalPath },
        workspace: {
          mode: "directory",
          requestedPath: canonicalPath,
          baseBranch: null,
          hostId: anchor.hostId,
          environmentId: null,
          path: canonicalPath,
          branchName: null,
          releasedAt: null,
          releasePending: false,
          retentionDeferredAt: null,
        },
        warnings,
      };
    }

    // worktree mode
    if (!anchor.isGitRepo) {
      throw new Error("Worktrees need a Git checkout; pass directory for a member repository.");
    }

    if (anchor.managed === false && anchor.path) {
      await this.assertWorktreeMatchesProjectRepo(owner, {
        hostId: anchor.hostId,
        path: anchor.path,
        isWorktree: anchor.isWorktree,
      });
    }

    const baseBranch = validated.baseBranch ?? anchor.branchName?.trim() ?? null;
    if (!baseBranch) {
      throw new Error("This thread's checkout has a detached HEAD; pass baseBranch.");
    }

    // Best-effort warning using bb--git's actual `workspaceStatus` RPC contract.
    const dirtyState = await this.checkWorktreeClean(anchor.id);
    if (dirtyState === "dirty") {
      warnings.push(
        `This checkout has uncommitted changes; the worktree starts from the last commit on ${baseBranch} and does not include them.`,
      );
    }

    return {
      target: { type: "worktree", hostId: anchor.hostId, baseBranch },
      workspace: {
        mode: "worktree",
        requestedPath: null,
        baseBranch,
        hostId: anchor.hostId,
        environmentId: null,
        path: null,
        branchName: null,
        releasedAt: null,
        releasePending: false,
        retentionDeferredAt: null,
      },
      warnings,
    };
  }

  /**
   * Returns normalized path variants (raw and host-canonicalized via `hosts.directory` when available)
   * so symlinked paths compare accurately against Git worktree entries.
   */
  private async pathVariants(hostId: string, rawPath: string): Promise<string[]> {
    const normalized = normalizeDirectoryPath(rawPath);
    const variants = [normalized];
    const hostsDirectory = this.bb.sdk.hosts?.directory;
    if (typeof hostsDirectory === "function") {
      try {
        const result = (await hostsDirectory({ hostId, path: rawPath })) as { directory?: string };
        if (typeof result?.directory === "string" && result.directory.trim()) {
          const canonical = normalizeDirectoryPath(result.directory);
          if (canonical && !variants.includes(canonical)) variants.push(canonical);
        }
      } catch {
        // Fall back to the normalized path when host canonicalization is unavailable.
      }
    }
    return variants;
  }

  /** Lists non-BB-managed linked Git worktrees of the project's source repository on `hostId`. */
  private async listProjectWorktrees(
    projectId: string,
    hostId: string,
  ): Promise<readonly { path: string; prunable: boolean }[] | null> {
    try {
      const result = (await this.bb.sdk.plugins.callRpc({
        pluginId: "environment-git-worktree",
        method: "listExistingWorktrees",
        input: { projectId, hostId },
        outputSchema: { parse: (v: unknown) => v } as never,
        signal: AbortSignal.timeout(2_000),
      })) as { worktrees?: readonly { path?: unknown; prunable?: unknown }[] } | null;
      if (!result || !Array.isArray(result.worktrees)) return null;
      return result.worktrees
        .filter(
          (entry): entry is { path: string; prunable?: unknown } =>
            typeof entry?.path === "string" && entry.path.trim().length > 0,
        )
        .map(entry => ({ path: entry.path, prunable: entry.prunable === true }));
    } catch {
      return null;
    }
  }

  /**
   * Verifies that an unmanaged checkout or linked worktree belongs to the project's
   * main Git repository on the same host, because BB's `managed-worktree` provider
   * always branches from the project's source repository rather than `anchor.path`.
   */
  private async assertWorktreeMatchesProjectRepo(
    owner: { projectId: string },
    anchor: { hostId: string; path: string; isWorktree?: boolean },
  ): Promise<void> {
    let project: Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["get"]>>;
    try {
      project = await this.bb.sdk.projects.get({ projectId: owner.projectId });
    } catch (cause) {
      throw new Error(
        `Could not verify the project's main repository checkout on this machine (${String(cause)}). Pass a prepared checkout as directory instead.`,
      );
    }

    const sources = Array.isArray(project?.sources) ? project.sources : null;
    const localSource = sources?.find(
      source =>
        source.type === "local_path" &&
        source.hostId === anchor.hostId &&
        typeof source.path === "string" &&
        source.path.trim().length > 0,
    );
    if (project?.kind === "personal" || (sources !== null && !localSource)) {
      throw new Error(
        "Worktrees require a project repository checkout on this machine; pass a prepared checkout as directory instead.",
      );
    }
    if (!localSource) {
      throw new Error(
        "Could not verify the project's main repository checkout on this machine; pass a prepared checkout as directory instead.",
      );
    }

    const [anchorPaths, projectPaths] = await Promise.all([
      this.pathVariants(anchor.hostId, anchor.path),
      this.pathVariants(anchor.hostId, localSource.path),
    ]);
    const samePath = (left: readonly string[], right: readonly string[]) => left.some(p => right.includes(p));
    const sameOrInside = (parents: readonly string[], children: readonly string[]) =>
      parents.some(parent => children.some(child => parent === child || isPathInside(parent, child)));

    if (!anchor.isWorktree) {
      if (sameOrInside(projectPaths, anchorPaths)) return;
      throw new Error(
        "Worktrees always branch from the project's main repository, which differs from this thread's directory. Pass a prepared checkout as directory instead.",
      );
    }

    // When the project's own source checkout is a linked worktree (e.g. from a bare repo),
    // exact equality proves this thread is on the project's source repository.
    if (samePath(projectPaths, anchorPaths)) return;

    // For any other unmanaged linked worktree, ask BB's git-worktree provider (which runs
    // `git worktree list` on the project's source repo) whether `anchor.path` belongs to it.
    const worktrees = await this.listProjectWorktrees(owner.projectId, anchor.hostId);
    if (worktrees === null) {
      throw new Error(
        "Could not verify that this thread's unmanaged worktree belongs to the project's main repository. Pass a prepared checkout as directory instead.",
      );
    }
    const matchesProjectWorktree = worktrees.some(entry => {
      if (entry.prunable) return false;
      const entryPath = normalizeDirectoryPath(entry.path);
      return anchorPaths.some(candidate => candidate === entryPath || isPathInside(entryPath, candidate));
    });
    if (!matchesProjectWorktree) {
      throw new Error(
        "Worktrees always branch from the project's main repository, which differs from this thread's directory. Pass a prepared checkout as directory instead.",
      );
    }
  }

  /**
   * Verifies via `bb--git` (`workspaceStatus` + `otherRepoChanges`) whether an
   * environment has a provably clean working tree with zero modified or untracked files.
   */
  private async checkWorktreeClean(environmentId: string | null): Promise<"clean" | "dirty" | "unreadable"> {
    if (!environmentId) return "unreadable";
    try {
      const status = (await this.bb.sdk.plugins.callRpc({
        pluginId: "bb--git",
        method: "workspaceStatus",
        input: { environmentId },
        outputSchema: { parse: (v: unknown) => v } as never,
        signal: AbortSignal.timeout(2_000),
      })) as {
        outcome?: string;
        workspace?: { workingTree?: { hasUncommittedChanges?: boolean; fileCount?: number; state?: string } };
      } | null;

      if (!status || status.outcome !== "available" || !status.workspace?.workingTree) {
        return "unreadable";
      }
      const wt = status.workspace.workingTree;
      if (wt.hasUncommittedChanges || (typeof wt.fileCount === "number" && wt.fileCount > 0)) {
        return "dirty";
      }
      if (wt.state === "untracked" || wt.state === "dirty_uncommitted" || wt.state === "dirty_and_committed_unmerged") {
        return "dirty";
      }

      // Also check nested/other repositories in the environment when `otherRepoChanges` is available.
      try {
        const other = (await this.bb.sdk.plugins.callRpc({
          pluginId: "bb--git",
          method: "otherRepoChanges",
          input: { keys: [environmentId] },
          outputSchema: { parse: (v: unknown) => v } as never,
          signal: AbortSignal.timeout(2_000),
        })) as Record<string, { repos?: { tally?: { filesCount?: number } }[] | null }> | null;
        const row = other?.[environmentId];
        if (row?.repos && row.repos.some(repo => (repo.tally?.filesCount ?? 0) > 0)) {
          return "dirty";
        }
      } catch {
        // Ignore if `otherRepoChanges` is not implemented on an older `bb--git` build.
      }
      return "clean";
    } catch {
      return "unreadable";
    }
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

  private enqueueMany(runs: readonly Run[], settings: SettingsValue, batch?: Batch): Run[] {
    if (runs.length === 0) return [];
    const rootThreadId = runs[0]!.rootThreadId;

    const claimed = this.db
      .transaction(() => {
        if (batch) {
          this.saveBatch(batch, { publish: false });
        }

        let nextSeq = this.allocateQueueSeqInTx();
        for (const run of runs) {
          if (run.queueSeq === null) {
            run.queueSeq = nextSeq++;
          }
          this.save(run, { publish: false });
        }
        const admitted = this.claimInTx(rootThreadId, settings);

        // Enforce queue limit AFTER admission (accounting for free and deadlock-escape slots); throwing rolls back atomically.
        const remainingQueued = (
          this.db
            .prepare(
              `SELECT count(*) AS count FROM runs
               WHERE json_extract(data, '$.rootThreadId') = ?
                 AND json_extract(data, '$.control') = 'agent'
                 AND json_extract(data, '$.status') = 'queued'`,
            )
            .get(rootThreadId) as { count: number }
        ).count;
        if (remainingQueued > MAX_QUEUED_PER_ROOT) {
          throw new Error(`Subagent queue for this thread is full (${MAX_QUEUED_PER_ROOT} waiting).`);
        }
        return admitted;
      })
      .immediate();

    this.publishRunsChanged([...runs, ...claimed]);
    return claimed;
  }

  private enqueue(run: Run, settings: SettingsValue): Run[] {
    return this.enqueueMany([run], settings);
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
      const readyBatches = new Set<string>();
      for (const run of queuedRuns) {
        if (this.disposed) return;
        const ownerState = rootState === "gone" ? "gone" : await checkCached(run.ownerThreadId);
        if (ownerState === "gone") {
          await this.serial(run.id, async () => {
            const fresh = this.get(run.id);
            if (fresh.status !== "queued" || fresh.control !== "agent") return;
            const batchId = this.db
              .transaction(() => {
                this.cancelQueuedInPlace(
                  fresh,
                  "Owner thread archived or deleted before the subagent started.",
                  { publish: false },
                );
                return this.advanceBatchIfOpenInTx(fresh, settings.worktreeRetentionHours);
              })
              .immediate();
            this.publishRunsChanged([fresh]);
            if (batchId) readyBatches.add(batchId);
          });
        } else if (ownerState === "transient") {
          canDrain = false;
        }
      }
      for (const batchId of readyBatches) {
        void this.deliverBatch(batchId).catch(cause => this.bb.log.warn(`Subagent batch delivery: ${String(cause)}`));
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
    run.settledAt = Date.now();
    run.queuedAt = null;
    run.queueSeq = null;
    run.admittedAt = null;
    run.lifecycleRevision += 1;
    run.statusSummary = "Stopped before it started.";
    run.summaryUpdatedAt = Date.now();
    this.save(run, options);
  }

  private batchProgressInTx(batch: Batch, retentionHours?: number): boolean {
    if (batch.state !== "open") return false;
    const members = batch.memberIds.map(id => this.get(id));
    if (!members.every(batchTerminal)) return false;
    const { text, digest } = batchEnvelope(batch, members, { retentionHours });
    const memberOutcomes: Record<string, "completed" | "failed" | "timed-out" | "killed" | "detached"> = {};
    for (const member of members) {
      memberOutcomes[member.id] = batchMemberOutcomeFor(member);
    }
    batch.state = "ready";
    batch.readyAt = Date.now();
    batch.memberOutcomes = memberOutcomes;
    batch.envelope = text;
    batch.envelopeDigest = digest;
    this.saveBatch(batch, { publish: false });
    return true;
  }

  private advanceBatchIfOpenInTx(run: Run, retentionHours?: number): string | null {
    if (!run.batchId) return null;
    const batch = this.getBatchOrNull(run.batchId);
    if (!batch || batch.state !== "open") return null;
    return this.batchProgressInTx(batch, retentionHours) ? batch.id : null;
  }

  /**
   * Routes a terminal or detachment notification either into the run's open
   * batch (suppressing individual wakes) or onto `run.notifications`.
   */
  private deliverInTx(
    run: Run,
    text: string,
    retentionHours?: number,
  ): { batchId: string | null; batchReady: boolean } {
    const batch = run.batchId ? this.getBatchOrNull(run.batchId) : null;
    if (batch && batch.state === "open") {
      this.save(run, { publish: false });
      const becameReady = this.batchProgressInTx(batch, retentionHours);
      return { batchId: batch.id, batchReady: becameReady };
    }
    run.notifications.push(text);
    this.save(run, { publish: false });
    return { batchId: null, batchReady: false };
  }

  private deliverBatch(id: string): Promise<void> {
    return this.serial(`batch:${id}`, async () => {
      if (this.disposed) return;
      const batch = this.getBatch(id);
      if (batch.state !== "ready" || !batch.envelope) return;
      const target = await this.resolveNotificationTarget(batch);
      if (!target) {
        batch.state = "abandoned";
        batch.envelope = null;
        this.saveBatch(batch);
        return;
      }
      // Persist `deliveredTo` BEFORE `threads.send` so Workstreams' synchronous `message.dispatch` provenance check sees it.
      batch.deliveredTo = target;
      batch.deliveryAttempts += 1;
      this.saveBatch(batch, { publish: false });
      try {
        const sent = await this.bb.sdk.threads.send({
          threadId: target,
          mode: "auto",
          input: [{ type: "text", text: batch.envelope, mentions: [] }],
        });
        // If BB queued the batch report onto an active nested worker, record its exact queued row ID on that worker.
        if (sent && typeof sent === "object" && "delivery" in sent && sent.delivery === "queued" && sent.queuedMessage?.id) {
          const targetRun = this.byThread(target);
          if (targetRun && targetRun.control === "agent" && isWorking(targetRun) && !targetRun.settling) {
            await this.serial(targetRun.id, async () => {
              const fresh = this.get(targetRun.id);
              if (fresh.control === "agent" && isWorking(fresh) && !fresh.settling) {
                fresh.awaitingDispatch = sent.queuedMessage!.id;
                fresh.awaitingDispatchKind = "batch-report";
                fresh.lifecycleRevision += 1;
                this.save(fresh);
              }
            });
          }
        }
        batch.state = "delivered";
        batch.deliveredAt = Date.now();
        batch.envelope = null;
        batch.lastError = null;
        this.saveBatch(batch);
      } catch (cause) {
        batch.lastError = String(cause);
        this.saveBatch(batch);
        throw cause;
      }
    });
  }

  private async prepareRun(
    owner: {
      id: string;
      projectId: string;
      environmentId: string;
      providerId: string;
    },
    defaults: {
      model?: string;
      reasoningLevel?: string;
      permissionMode: string;
      serviceTier?: string | null;
    },
    rootThreadId: string,
    depth: number,
    settings: SettingsValue,
    input: z.infer<typeof createInput>,
    batchContext?: {
      batchId: string;
      batchIndex: number;
      defaultTimeout: number;
    },
  ): Promise<{ run: Run; warnings: string[] }> {
    const execution = await this.resolveExecution(owner, defaults, input);
    const workspaceResolved = await this.resolveWorkspace(owner, input);

    let timeoutSeconds: number;
    if (batchContext) {
      if (input.timeout === 0) {
        throw new Error("Batch members require a finite timeout (timeout: 0 is not allowed in subagent_batch).");
      }
      timeoutSeconds = input.timeout ?? batchContext.defaultTimeout;
    } else {
      timeoutSeconds = input.timeout ?? settings.defaultTimeout;
    }

    const timeoutMs = timeoutSeconds === 0 ? null : timeoutSeconds * 1000;
    const now = Date.now();
    const title = input.title ?? input.task.slice(0, 80);

    const run: Run = {
      id: randomUUID(),
      ownerThreadId: owner.id,
      rootThreadId,
      threadId: null,
      title,
      task: input.task,
      depth,
      providerId: execution.providerId,
      model: execution.model ?? null,
      requestedModel: execution.requestedModel,
      reasoningLevel: execution.reasoningLevel ?? null,
      executionNotes: execution.notes,
      statusSummary: extractOneSentenceSummary(input.task, `Queued worker thread for ${title}.`),
      summaryUpdatedAt: now,
      summaryFingerprint: null,
      lifecycleRevision: 0,
      createdAt: now,
      queuedAt: now,
      queueSeq: null,
      admittedAt: null,
      settledAt: null,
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
      batchId: batchContext?.batchId ?? null,
      batchIndex: batchContext?.batchIndex ?? null,
      workspace: workspaceResolved.workspace,
      launch: {
        projectId: owner.projectId,
        environmentId: owner.environmentId,
        permissionMode: execution.permissionMode,
        serviceTier: execution.serviceTier,
        target: workspaceResolved.target,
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

    return {
      run,
      warnings: [...workspaceResolved.warnings, ...execution.notes],
    };
  }

  private async resolveOwnerForCreate(ownerThreadId: string) {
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
    return {
      owner: {
        id: owner.id,
        projectId: owner.projectId,
        environmentId: owner.environmentId,
        providerId: owner.providerId,
      },
      defaults,
      rootThreadId,
      depth,
      settings,
    };
  }

  async create(ownerThreadId: string, input: z.infer<typeof createInput>): Promise<CreateResult> {
    const { owner, defaults, rootThreadId, depth, settings } = await this.resolveOwnerForCreate(ownerThreadId);
    const { run, warnings } = await this.prepareRun(owner, defaults, rootThreadId, depth, settings, input);

    const claimed = this.enqueue(run, settings);
    const claimedSelf = claimed.find(candidate => candidate.id === run.id);
    for (const other of claimed) {
      if (other.id === run.id) continue;
      void this.launch(other, { inline: false }).catch(cause =>
        this.bb.log.warn(`Subagent background launch ${other.id}: ${String(cause)}`),
      );
    }
    if (claimedSelf) {
      const launched = await this.launch(claimedSelf, { inline: true });
      return { run: launched, warnings };
    }
    return { run: this.get(run.id), warnings };
  }

  async createBatch(ownerThreadId: string, input: z.infer<typeof batchInput>): Promise<BatchCreateResult> {
    const { owner, defaults, rootThreadId, depth, settings } = await this.resolveOwnerForCreate(ownerThreadId);
    const batchId = randomUUID();
    const defaultMemberTimeout = input.timeout ?? (settings.defaultTimeout > 0 ? settings.defaultTimeout : 86400);

    // Prepare and validate EVERY member before touching SQLite so validation failures are all-or-nothing.
    const preparedRuns: Run[] = [];
    const warnings: string[] = [];
    for (let i = 0; i < input.tasks.length; i++) {
      const member = input.tasks[i]!;
      const merged: z.infer<typeof createInput> = {
        task: member.task,
        title: member.title,
        provider: member.provider ?? input.provider,
        model: member.model ?? input.model,
        reasoningLevel: member.reasoningLevel ?? input.reasoningLevel,
        timeout: member.timeout,
        directory: member.directory ?? input.directory,
        worktree: member.worktree ?? input.worktree,
        baseBranch: member.baseBranch ?? input.baseBranch,
      };
      const prepared = await this.prepareRun(owner, defaults, rootThreadId, depth, settings, merged, {
        batchId,
        batchIndex: i,
        defaultTimeout: defaultMemberTimeout,
      });
      preparedRuns.push(prepared.run);
      for (const w of prepared.warnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }
    }

    const batch: Batch = {
      id: batchId,
      ownerThreadId,
      rootThreadId,
      title: input.title,
      memberIds: preparedRuns.map(r => r.id),
      createdAt: Date.now(),
      state: "open",
      readyAt: null,
      deliveredAt: null,
      deliveredTo: null,
      memberOutcomes: null,
      envelope: null,
      envelopeDigest: null,
      deliveryAttempts: 0,
      lastError: null,
    };

    const claimed = this.enqueueMany(preparedRuns, settings, batch);
    const claimedBatchMembers = claimed.filter(r => r.batchId === batchId);
    const claimedOthers = claimed.filter(r => r.batchId !== batchId);

    for (const other of claimedOthers) {
      void this.launch(other, { inline: false }).catch(cause =>
        this.bb.log.warn(`Subagent background launch ${other.id}: ${String(cause)}`),
      );
    }

    // Await claimed batch members concurrently (inline: false so one spawn failure marks that member failed instead of aborting the batch).
    await Promise.allSettled(claimedBatchMembers.map(member => this.launch(member, { inline: false })));

    const latestRuns = preparedRuns.map(r => this.get(r.id));
    const latestBatch = batchSummarySchema.parse(this.getBatch(batchId));
    return { batch: latestBatch, runs: latestRuns, warnings };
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

  /**
   * Re-validates a queued `reuse` or `directory` target at admission time using
   * real SDK `heldBy` strings and `hosts.directory`.
   */
  private async revalidateTarget(run: Run, target: LaunchTarget): Promise<LaunchTarget> {
    if (target.type === "directory") {
      const hostsDirectory = this.bb.sdk.hosts?.directory;
      let canonicalPath = target.path;
      if (typeof hostsDirectory === "function") {
        try {
          const dirResult = (await hostsDirectory({ hostId: target.hostId, path: target.path })) as {
            directory?: string;
          };
          if (typeof dirResult?.directory === "string" && dirResult.directory.trim()) {
            canonicalPath = dirResult.directory.replace(/[\\/]+$/, "") || dirResult.directory;
          }
        } catch (cause) {
          throw new Error(`Directory no longer available on host: ${target.path} (${String(cause)}).`);
        }
      }
      if (run.launch?.projectId) {
        try {
          const envs = (await this.bb.sdk.environments.list({
            hostId: target.hostId,
            path: canonicalPath,
            limit: 20,
          } as Parameters<BbPluginApi["sdk"]["environments"]["list"]>[0])) as unknown as {
            id: string;
            projectId: string;
            status: string;
            lifecycle?: { phase?: string } | null;
            heldBy?: unknown;
          }[];
          const activeEnvs = envs.filter(e => !e.lifecycle?.phase || e.lifecycle.phase === "active");
          if (activeEnvs.some(e => e.projectId !== run.launch!.projectId)) {
            throw new Error("That directory now belongs to another project's environment.");
          }
          const reusable = activeEnvs.find(
            e => e.projectId === run.launch!.projectId && e.status === "ready" && !isPluginHeld(e.heldBy),
          );
          if (reusable) {
            return { type: "reuse", environmentId: reusable.id };
          }
          if (activeEnvs.some(e => isPluginHeld(e.heldBy))) {
            throw new Error("That directory is held by another plugin environment.");
          }
        } catch (cause) {
          if (
            cause instanceof Error &&
            (cause.message.includes("another project") || cause.message.includes("held by another plugin"))
          ) {
            throw cause;
          }
        }
      }
      return { type: "directory", hostId: target.hostId, path: canonicalPath };
    }

    if (target.type !== "reuse") return target;
    try {
      const env = (await this.bb.sdk.environments.get({ environmentId: target.environmentId })) as unknown as {
        status?: string;
        lifecycle?: { phase?: string } | null;
        heldBy?: unknown;
      };
      const gone =
        (env.status && env.status !== "ready" && env.status !== "active") ||
        (env.lifecycle?.phase && env.lifecycle.phase !== "active") ||
        isPluginHeld(env.heldBy);
      if (!gone) return target;
      if (run.workspace.mode === "directory" && run.workspace.requestedPath && run.workspace.hostId) {
        return this.revalidateTarget(run, {
          type: "directory",
          hostId: run.workspace.hostId,
          path: run.workspace.requestedPath,
        });
      }
      throw new Error("The original environment is gone.");
    } catch (cause) {
      if (
        cause instanceof Error &&
        (cause.message === "The original environment is gone." ||
          cause.message.includes("Directory no longer available") ||
          cause.message.includes("another project") ||
          cause.message.includes("held by another plugin"))
      ) {
        throw cause;
      }
      if (isNotFoundError(cause)) {
        if (run.workspace.mode === "directory" && run.workspace.requestedPath && run.workspace.hostId) {
          return this.revalidateTarget(run, {
            type: "directory",
            hostId: run.workspace.hostId,
            path: run.workspace.requestedPath,
          });
        }
        throw new Error("The original environment is gone.");
      }
      // Fake test hosts without `environments.get` stubbed keep the target.
      return target;
    }
  }

  private async recordWorkspaceFacts(run: Run, thread?: { environmentId?: string | null }) {
    if (!run.threadId) return;
    let envId = thread?.environmentId ?? run.workspace.environmentId;
    if (!envId) {
      try {
        const fetched = await this.bb.sdk.threads.get({ threadId: run.threadId });
        envId = fetched.environmentId ?? null;
      } catch {
        return;
      }
    }
    if (!envId) return;
    const envChanged = run.workspace.environmentId !== envId;
    let changed = false;
    if (envChanged) {
      run.workspace.environmentId = envId;
      changed = true;
    }
    // Always refresh path/branchName when `environmentId` changes (e.g. after worktree restore or directory switch).
    if (envChanged || !run.workspace.path || (run.workspace.mode === "worktree" && !run.workspace.branchName)) {
      try {
        const env = (await this.bb.sdk.environments.get({ environmentId: envId })) as unknown as {
          hostId?: string | null;
          path?: string | null;
          branchName?: string | null;
        };
        if (env.hostId && run.workspace.hostId !== env.hostId) {
          run.workspace.hostId = env.hostId;
          changed = true;
        }
        if (env.path !== undefined && env.path !== run.workspace.path) {
          run.workspace.path = env.path ?? null;
          changed = true;
        }
        if (env.branchName !== undefined && env.branchName !== run.workspace.branchName) {
          run.workspace.branchName = env.branchName ?? null;
          changed = true;
        }
      } catch {
        // Ignore when environment lookup is unavailable.
      }
    }
    if (changed) this.save(run);
  }

  private async spawnWorkerLocked(run: Run, options: { inline: boolean }): Promise<Run> {
    let shouldPostReconcile = false;
    this.launching.add(run.id);
    try {
      const launch = run.launch;
      if (!launch) throw new Error("Missing launch parameters for queued subagent.");
      const rawTarget = launch.target ?? { type: "reuse" as const, environmentId: launch.environmentId };
      const target = await this.revalidateTarget(run, rawTarget);
      const child = await this.bb.sdk.threads.spawn({
        projectId: launch.projectId,
        environment: spawnEnvironmentFor(target),
        lifecycleOwnerThreadId: run.rootThreadId,
        visibility: "hidden",
        prompt: run.task,
        title: run.title,
        pluginMetadata: { runId: run.id },
        providerId: run.providerId ?? undefined,
        model: run.model ?? undefined,
        reasoningLevel: run.reasoningLevel ?? undefined,
        permissionMode: launch.permissionMode as PermissionMode,
        serviceTier: launch.serviceTier ?? undefined,
      });

      run.threadId = child.id;
      if (child.environmentId) run.workspace.environmentId = child.environmentId;
      run.queuedAt = null;
      run.queueSeq = null;
      run.lifecycleRevision += 1;
      if (child.status === "pending") {
        run.status = "starting";
        run.statusSummary =
          run.workspace.mode === "worktree"
            ? "Preparing worktree and waiting for BB to start the worker."
            : "Waiting for BB to start the worker.";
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
      await this.recordWorkspaceFacts(run, child);
    } catch (cause) {
      const settings = await this.settings().catch(() => null);
      run.status = "failed";
      run.error = String(cause);
      run.settledAt = Date.now();
      run.queuedAt = null;
      run.queueSeq = null;
      run.lifecycleRevision += 1;
      run.statusSummary = extractOneSentenceSummary(run.error, run.title);
      run.summaryUpdatedAt = Date.now();
      if (run.threadId) {
        run.cleanupPending = true;
      }
      if (options.inline) {
        this.save(run);
        if (run.threadId) await this.cleanup(run);
        this.scheduleDrain(run.rootThreadId);
        throw cause;
      }
      const delivery = this.db
        .transaction(() =>
          this.deliverInTx(
            run,
            `Subagent ${JSON.stringify(run.title)} (${run.id}) failed to start: ${String(cause)}`,
            settings?.worktreeRetentionHours ?? DEFAULT_WORKTREE_RETENTION_HOURS,
          ),
        )
        .immediate();
      this.publishRunsChanged([run]);
      if (run.threadId) await this.cleanup(run);
      this.scheduleDrain(run.rootThreadId);
      if (delivery.batchId) {
        if (delivery.batchReady) await this.deliverBatch(delivery.batchId);
      } else {
        await this.notify(run);
      }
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
    const wasRestored = Boolean(run.pendingResume?.restored);
    run.resumeCount += 1;
    run.error = null;
    run.cleanupPending = false;
    run.pendingResume = null;
    run.queuedAt = null;
    run.queueSeq = null;
    run.settledAt = null;
    run.sinceSeq = baselineSeq;
    run.outputCheck = null;
    run.outputWarning = wasRestored ? "Restored worktree carried committed branch state only." : null;
    run.continuation = null;
    run.restatementRequested = false;
    run.summaryFingerprint = null;
    // Clear release/retention state whenever a worktree run successfully resumes (restored OR unarchived within grace).
    if (run.workspace.mode === "worktree") {
      run.workspace.releasedAt = null;
      run.workspace.releasePending = false;
      run.workspace.retentionDeferredAt = null;
    }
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
      const child = await this.bb.sdk.threads.get({ threadId: run.threadId });
      if (child.archivedAt) {
        await this.bb.sdk.threads.unarchive({ threadId: run.threadId });
      }

      // If a released worktree was retired by BB, trigger restoreEnvironment and wait in `restoring` phase.
      const refreshed = child.archivedAt ? await this.bb.sdk.threads.get({ threadId: run.threadId }) : child;
      if (refreshed.canRestoreEnvironment) {
        run.pendingResume = {
          ...pending,
          attemptId: pending.attemptId ?? randomUUID(),
          phase: "restoring",
          restored: true,
        };
        run.status = "starting";
        run.lifecycleRevision += 1;
        run.statusSummary = "Restoring worker worktree before resuming.";
        run.summaryUpdatedAt = Date.now();
        this.save(run);
        await this.bb.sdk.threads.restoreEnvironment({ threadId: run.threadId });
        return this.get(run.id);
      }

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

      // Persist the dispatch boundary and sending phase BEFORE send so crash recovery never blindly replays.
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
      await this.recordWorkspaceFacts(run);
      return this.get(run.id);
    } catch (cause) {
      const settings = await this.settings().catch(() => null);
      Object.assign(run, before, {
        awaitingDispatch: null,
        awaitingDispatchKind: null,
        cleanupPending: true,
        lifecycleRevision: run.lifecycleRevision + 1,
      });
      if (options.inline) {
        this.save(run);
        await this.cleanup(run).catch(failure => this.bb.log.warn(`Subagent resume rollback: ${String(failure)}`));
        this.scheduleDrain(run.rootThreadId);
        throw cause;
      }
      const delivery = this.db
        .transaction(() =>
          this.deliverInTx(
            run,
            `Subagent ${JSON.stringify(run.title)} (${run.id}) failed to resume: ${String(cause)}`,
            settings?.worktreeRetentionHours ?? DEFAULT_WORKTREE_RETENTION_HOURS,
          ),
        )
        .immediate();
      this.publishRunsChanged([run]);
      await this.cleanup(run).catch(failure => this.bb.log.warn(`Subagent resume rollback: ${String(failure)}`));
      this.scheduleDrain(run.rootThreadId);
      if (delivery.batchId) {
        if (delivery.batchReady) await this.deliverBatch(delivery.batchId);
      } else {
        await this.notify(run);
      }
      return this.get(run.id);
    } finally {
      this.launching.delete(run.id);
    }
  }

  /**
   * Stops the worker runtime and archives shared/directory runs. Retained
   * worktree runs are stopped without archiving so BB does not retire the
   * worktree before inspection or `subagent_resume`.
   */
  private async cleanup(run: Run, options?: { forceArchive?: boolean }) {
    if (!run.threadId) return;
    const keepWorktree =
      !options?.forceArchive &&
      run.workspace.mode === "worktree" &&
      run.workspace.releasedAt === null;

    if (!keepWorktree) {
      try {
        await this.bb.sdk.threads.archive({ threadId: run.threadId });
      } catch (cause) {
        if (!isNotFoundError(cause)) throw cause;
      }
    }
    try {
      await this.bb.sdk.threads.stop({ threadId: run.threadId });
    } catch (cause) {
      if (!isNotFoundError(cause)) throw cause;
    }
    run.cleanupPending = false;
    this.save(run);
  }

  private async releaseWorktree(run: Run): Promise<Run> {
    if (run.workspace.mode !== "worktree") {
      throw new Error("removeWorktree applies only to worktree subagents.");
    }
    if (run.workspace.releasedAt !== null && !run.workspace.releasePending) return run;
    // Persist retryable release intent BEFORE archive; only stamp `releasedAt` once cleanup succeeds.
    run.workspace.releasePending = true;
    run.cleanupPending = true;
    run.lifecycleRevision += 1;
    this.save(run);
    await this.cleanup(run, { forceArchive: true });
    run.workspace.releasedAt = Date.now();
    run.workspace.releasePending = false;
    run.lifecycleRevision += 1;
    this.save(run);
    return this.get(run.id);
  }

  private async releaseExpiredWorktrees(settings: SettingsValue) {
    const retentionHours = settings.worktreeRetentionHours ?? DEFAULT_WORKTREE_RETENTION_HOURS;
    if (retentionHours <= 0) return;
    const cutoff = Date.now() - retentionHours * 3_600_000;
    const candidates = this.query(
      `json_extract(data, '$.control') = 'agent'
         AND json_extract(data, '$.workspace.mode') = 'worktree'
         AND json_extract(data, '$.workspace.releasedAt') IS NULL
         AND json_extract(data, '$.settledAt') IS NOT NULL
         AND json_extract(data, '$.settledAt') <= ?
         AND json_extract(data, '$.status') NOT IN (${WORKING_SQL}, 'queued')`,
      [cutoff],
    );
    for (const candidate of candidates) {
      if (this.disposed) return;
      await this.serial(candidate.id, async () => {
        const fresh = this.get(candidate.id);
        if (
          fresh.control !== "agent" ||
          fresh.workspace.mode !== "worktree" ||
          fresh.workspace.releasedAt !== null ||
          isWorking(fresh) ||
          fresh.status === "queued"
        ) {
          return;
        }
        if (fresh.workspace.releasePending) {
          await this.releaseWorktree(fresh);
          return;
        }
        // Never automatically discard a worktree without a verified clean working tree.
        const cleanliness = await this.checkWorktreeClean(fresh.workspace.environmentId);
        if (cleanliness === "clean") {
          await this.releaseWorktree(fresh);
          return;
        }
        if (fresh.workspace.retentionDeferredAt === null) {
          fresh.workspace.retentionDeferredAt = Date.now();
          fresh.lifecycleRevision += 1;
          const loc = fresh.workspace.path ?? fresh.workspace.environmentId ?? "its worktree";
          const reason =
            cleanliness === "dirty"
              ? `Worktree ${loc} for subagent ${JSON.stringify(fresh.title)} (${fresh.id}) still has uncommitted changes after ${retentionHours}h, so automatic retention kept it. Inspect or commit its changes, or call subagent_kill({ id: ${JSON.stringify(fresh.id)}, removeWorktree: true }) to discard it.`
              : `Could not verify clean Git status for worktree ${loc} of subagent ${JSON.stringify(fresh.title)} (${fresh.id}) after ${retentionHours}h, so automatic retention kept it. Call subagent_kill({ id: ${JSON.stringify(fresh.id)}, removeWorktree: true }) to release it explicitly.`;
          fresh.notifications.push(reason);
          this.save(fresh);
          await this.notify(fresh).catch(cause =>
            this.bb.log.warn(`Subagent dirty-worktree notice ${fresh.id}: ${String(cause)}`),
          );
        }
      }).catch(cause => this.bb.log.warn(`Subagent worktree sweep ${candidate.id}: ${String(cause)}`));
    }
  }

  /**
   * Resolves a live notification target by checking `ownerThreadId` first, then
   * walking up the parent chain to `rootThreadId` if an intermediate owner was
   * archived, deleted, or is a terminal agent-controlled subagent (such as a
   * stopped-but-unarchived worktree coordinator).
   */
  private async resolveNotificationTarget(
    target: Pick<Run, "ownerThreadId" | "rootThreadId">,
  ): Promise<string | null> {
    const visited = new Set<string>();
    let candidate: string | null = target.ownerThreadId;
    while (candidate && !visited.has(candidate)) {
      visited.add(candidate);
      const ownerRun = this.byThread(candidate);
      // Skip terminal agent-controlled subagent runs even when their BB thread is still unarchived (retained worktrees).
      const terminalAgentWorker =
        ownerRun !== undefined &&
        ownerRun.control === "agent" &&
        !isWorking(ownerRun) &&
        ownerRun.status !== "queued";
      if (!terminalAgentWorker) {
        const state = await this.checkThreadLiveness(candidate);
        if (state === "alive") return candidate;
        if (state === "transient") throw new Error(`Transient error checking notification target ${candidate}.`);
      }
      candidate = ownerRun ? ownerRun.ownerThreadId : candidate !== target.rootThreadId ? target.rootThreadId : null;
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
    const preservedNote =
      run.outputWarning && run.outputWarning.includes("Restored worktree carried committed branch state only.")
        ? "Restored worktree carried committed branch state only."
        : null;
    const warnings = [preservedNote, harvest.selection.warning, harvest.continuationLapsed].filter(
      (part): part is string => Boolean(part && part.trim()),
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

  /** Phase 2 nested batch waiting: returns an open/ready child batch owned by this worker. */
  private openOwnedBatch(workerThreadId: string): Batch | undefined {
    return this.queryBatches(
      "json_extract(data, '$.ownerThreadId') = ? AND json_extract(data, '$.state') IN ('open', 'ready')",
      [workerThreadId],
      1,
    )[0];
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
    const ownedBatch = thread.status === "idle" ? this.openOwnedBatch(run.threadId) : undefined;
    const expected =
      thread.status !== "idle"
        ? { reason: "active" as const, detail: null }
        : ownedBatch
          ? { reason: "batch" as const, detail: ownedBatch.title }
          : this.directoryContinuation(harvest.latestTurn, thread.environmentId) ??
            (await this.queuedContinuation(run, thread));
    const turnId = harvest.latestTurn?.turnId ?? null;
    if (!expected) {
      run.continuation = null;
      return false;
    }
    const now = Date.now();
    // Apply elapsed grace ONLY to the same continuation reason and turn; changing from `batch` to `queued-message` starts fresh.
    if (
      run.continuation &&
      run.continuation.turnId === turnId &&
      run.continuation.reason === expected.reason &&
      expected.reason !== "active" &&
      expected.reason !== "batch" &&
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
    if (!run.continuation || run.continuation.turnId !== turnId || run.continuation.reason !== expected.reason) {
      run.continuation = { ...expected, turnId, since: now };
    }
    run.lifecycleRevision += 1;
    run.statusSummary =
      expected.reason === "batch"
        ? `Waiting for batch ${JSON.stringify(expected.detail ?? "subagents")} to finish.`
        : expected.reason === "environment-directory"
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

  private cancelQueuedChildrenInTx(ownerThreadId: string, retentionHours?: number): { count: number; readyBatches: string[] } {
    const children = this.query(
      "json_extract(data, '$.ownerThreadId') = ? AND json_extract(data, '$.control') = 'agent' AND json_extract(data, '$.status') = 'queued'",
      [ownerThreadId],
    );
    const readyBatches: string[] = [];
    for (const child of children) {
      this.cancelQueuedInPlace(child, "Owner subagent ended before this run started.", { publish: false });
      const ready = this.advanceBatchIfOpenInTx(child, retentionHours);
      if (ready) readyBatches.push(ready);
    }
    return { count: children.length, readyBatches };
  }

  private async finish(
    run: Run,
    targetStatus: SettledStatus,
    error: string | null = null,
    preHarvest?: Harvest,
    fallbackText?: string | null,
    options?: { forceReleaseWorktree?: boolean },
  ) {
    const settings = await this.settings().catch(() => null);
    const retentionHours = settings?.worktreeRetentionHours ?? DEFAULT_WORKTREE_RETENTION_HOURS;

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
      await this.recordWorkspaceFacts(run);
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

    // Release worktree immediately when provisioning failed or explicit force-release was requested.
    const releaseNow =
      Boolean(options?.forceReleaseWorktree) ||
      (run.workspace.mode === "worktree" &&
        targetStatus === "failed" &&
        !run.output &&
        !run.workspace.path);
    if (releaseNow && run.workspace.mode === "worktree" && run.workspace.releasedAt === null) {
      run.workspace.releasedAt = Date.now();
    }

    let delivery: { batchId: string | null; batchReady: boolean } = { batchId: null, batchReady: false };
    let childReadyBatches: string[] = [];

    this.db
      .transaction(() => {
        const cancelled = run.threadId
          ? this.cancelQueuedChildrenInTx(run.threadId, retentionHours)
          : { count: 0, readyBatches: [] };
        childReadyBatches = cancelled.readyBatches;
        if (cancelled.count > 0) {
          const note = `${cancelled.count} queued subagent${cancelled.count === 1 ? "" : "s"} it created ${
            cancelled.count === 1 ? "was" : "were"
          } cancelled; resume ${cancelled.count === 1 ? "it" : "them"} with subagent_resume.`;
          run.outputWarning = run.outputWarning ? `${run.outputWarning} ${note}` : note;
        }
        run.status = targetStatus;
        run.error = error;
        run.settledAt = Date.now();
        run.settling = null;
        run.cleanupPending = Boolean(run.threadId);
        run.continuation = null;
        run.awaitingDispatch = null;
        run.awaitingDispatchKind = null;
        run.pendingResume = null;
        run.queuedAt = null;
        run.queueSeq = null;
        run.lifecycleRevision += 1;
        const envelope = completionEnvelope(run, { retentionHours });
        delivery = this.deliverInTx(run, envelope, retentionHours);
      })
      .immediate();
    this.publishRunsChanged([run]);

    await this.cleanup(run, { forceArchive: releaseNow });
    this.scheduleDrain(run.rootThreadId);

    for (const childBatchId of childReadyBatches) {
      void this.deliverBatch(childBatchId).catch(cause =>
        this.bb.log.warn(`Subagent child batch delivery: ${String(cause)}`),
      );
    }
    if (delivery.batchId) {
      if (delivery.batchReady) await this.deliverBatch(delivery.batchId);
    } else {
      await this.notify(run);
    }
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

  /**
   * Advances a run that is still inside `pendingResume` (`queued`, `restoring`,
   * or `sending`) when a `thread.idle`/`thread.failed` event or reconcile tick
   * arrives, ensuring a restore's `thread.idle` delivers the resume message
   * instead of settling on the old turn.
   */
  private async advancePendingResumeLocked(
    run: Run,
    child: { status: string; archivedAt: number | null; canRestoreEnvironment?: boolean },
    retentionHours: number,
    options?: { failed?: string },
  ): Promise<"handled" | "continue"> {
    const pending = run.pendingResume;
    if (!pending || run.status !== "starting" || !run.threadId) return "continue";

    if (pending.phase === "restoring") {
      if (options?.failed || child.status === "error") {
        const reason = options?.failed
          ? `Could not restore the worker's worktree: ${options.failed}`
          : "Could not restore the worker's worktree.";
        const delivery = this.db
          .transaction(() => {
            run.status = pending.previous;
            run.error = reason;
            run.pendingResume = null;
            run.queuedAt = null;
            run.queueSeq = null;
            run.admittedAt = null;
            run.lifecycleRevision += 1;
            return this.deliverInTx(
              run,
              `Subagent ${JSON.stringify(run.title)} (${run.id}) failed to resume: ${reason}`,
              retentionHours,
            );
          })
          .immediate();
        this.publishRunsChanged([run]);
        this.scheduleDrain(run.rootThreadId);
        if (delivery.batchId) {
          if (delivery.batchReady) await this.deliverBatch(delivery.batchId);
        } else {
          await this.notify(run);
        }
        return "handled";
      }
      if (child.status === "pending" || child.status === "starting") return "handled";
      if (child.status === "idle") {
        if (child.canRestoreEnvironment) {
          await this.bb.sdk.threads.restoreEnvironment({ threadId: run.threadId });
          return "handled";
        }
        await this.deliverResumeLocked(run, { inline: false });
        return "handled";
      }
      return "handled";
    }

    if (pending.phase === "queued" || child.archivedAt) {
      await this.deliverResumeLocked(run, { inline: false });
      return "handled";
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
      return "handled";
    }
    const turnStarted = await this.hasTurnStartedAfter(run.threadId, pending.baselineSeq);
    if (turnStarted === true || child.status === "active" || child.status === "starting") {
      this.applyResumeDelivered(run, { delivery: "sent" }, pending.baselineSeq);
      return "continue";
    }
    await this.finish(
      run,
      "failed",
      "Interrupted while delivering resume; inspect the transcript before calling subagent_resume again.",
    );
    return "handled";
  }

  async settle(threadId: string, failed?: string, lastAssistantText?: string | null) {
    if (this.disposed) return;
    const runId = this.watched.get(threadId);
    if (!runId) return;
    await this.serial(runId, async () => {
      if (this.disposed) return;
      const run = this.get(runId);
      if (run.control !== "agent" || !isWorking(run) || run.settling) return;
      // Route restore/sending idle/error events through the resume state machine instead of settling the old turn.
      if (run.status === "starting" && run.pendingResume && run.threadId) {
        const settings = await this.settings().catch(() => null);
        const retentionHours = settings?.worktreeRetentionHours ?? DEFAULT_WORKTREE_RETENTION_HOURS;
        const child = await this.bb.sdk.threads.get({ threadId: run.threadId });
        const result = await this.advancePendingResumeLocked(run, child, retentionHours, { failed });
        if (result === "handled") return;
      }
      const fresh = this.get(runId);
      if (fresh.control !== "agent" || !isWorking(fresh) || fresh.settling) return;
      if (failed) {
        await this.finish(fresh, "failed", failed, undefined, lastAssistantText);
      } else {
        await this.settleIdle(fresh, lastAssistantText, { fromEvent: true });
      }
    });
  }

  async kill(
    caller: string,
    id: string,
    reason: string,
    options?: { removeWorktree?: boolean },
  ) {
    return this.serial(id, async () => {
      const run = this.get(id);
      if (!this.owns(caller, run)) throw new Error("This subagent belongs to another thread.");
      if (run.control !== "agent") {
        throw new Error("The user detached this session; it cannot be killed by an agent.");
      }
      if (options?.removeWorktree && run.workspace.mode !== "worktree") {
        throw new Error("removeWorktree applies only to worktree subagents.");
      }
      const settings = await this.settings().catch(() => null);
      const retentionHours = settings?.worktreeRetentionHours ?? DEFAULT_WORKTREE_RETENTION_HOURS;

      if (run.status === "queued") {
        const wasResume = Boolean(run.pendingResume);
        const delivery = this.db
          .transaction(() => {
            this.cancelQueuedInPlace(run, reason, { publish: false });
            if (!wasResume && caller !== run.ownerThreadId) {
              return this.deliverInTx(
                run,
                `Subagent ${JSON.stringify(run.title)} (${run.id}) killed before starting. ${reason}`,
                retentionHours,
              );
            }
            const ready = this.advanceBatchIfOpenInTx(run, retentionHours);
            return { batchId: ready, batchReady: Boolean(ready) };
          })
          .immediate();
        this.publishRunsChanged([run]);
        if (delivery.batchId) {
          if (delivery.batchReady) await this.deliverBatch(delivery.batchId);
        } else if (run.notifications.length > 0) {
          await this.notify(run);
        }
        if (wasResume && options?.removeWorktree) {
          return this.releaseWorktree(this.get(id));
        }
        return this.get(id);
      }
      if (isWorking(run)) {
        await this.finish(run, "killed", reason, undefined, undefined, {
          forceReleaseWorktree: options?.removeWorktree,
        });
        return this.get(id);
      }
      if (options?.removeWorktree) {
        return this.releaseWorktree(run);
      }
      return this.get(id);
    });
  }

  async killBatch(caller: string, batchId: string, reason: string, options?: { removeWorktree?: boolean }) {
    const batch = this.getBatch(batchId);
    if (!this.owns(caller, batch)) throw new Error("This subagent batch belongs to another thread.");
    const isOpen = batch.state === "open";
    const results: Run[] = [];
    for (const memberId of batch.memberIds) {
      const member = this.get(memberId);
      if (member.control !== "agent") {
        results.push(member);
        continue;
      }
      const memberActive = isWorking(member) || member.status === "queued";
      // Never let a closed batch kill a member that was later resumed independently.
      if (isOpen && memberActive) {
        results.push(
          await this.kill(caller, memberId, reason, {
            removeWorktree: options?.removeWorktree && member.workspace.mode === "worktree" ? true : undefined,
          }),
        );
      } else if (!memberActive && options?.removeWorktree && member.workspace.mode === "worktree") {
        results.push(await this.kill(caller, memberId, reason, { removeWorktree: true }));
      } else {
        results.push(member);
      }
    }
    return {
      batch: batchSummarySchema.parse(this.getBatch(batchId)),
      runs: results,
    };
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
      const child = await this.bb.sdk.threads.get({ threadId: run.threadId });
      if (child.archivedAt) {
        await this.bb.sdk.threads.unarchive({ threadId: run.threadId });
      }
      await this.bb.sdk.threads.update({
        threadId: run.threadId,
        visibility: "visible",
        parentThreadId: run.ownerThreadId,
      });
      await this.recordWorkspaceFacts(run, child);
      const settings = await this.settings().catch(() => null);
      const retentionHours = settings?.worktreeRetentionHours ?? DEFAULT_WORKTREE_RETENTION_HOURS;

      const wasWorking = isWorking(run);
      const wsSuffix =
        run.workspace.mode !== "shared" && (run.workspace.path ?? run.workspace.requestedPath)
          ? ` (workspace: ${run.workspace.path ?? run.workspace.requestedPath})`
          : "";

      const delivery = this.db
        .transaction(() => {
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
          return this.deliverInTx(
            run,
            `The user detached subagent ${JSON.stringify(run.title)} (${run.id}) into child thread @thread:${run.threadId}${wsSuffix}.`,
            retentionHours,
          );
        })
        .immediate();
      this.publishRunsChanged([run]);

      if (wasWorking) this.scheduleDrain(run.rootThreadId);
      if (delivery.batchId) {
        if (delivery.batchReady) await this.deliverBatch(delivery.batchId);
      } else {
        await this.notify(run);
      }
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

    const settings = await this.settings().catch(() => null);
    const retentionHours = settings?.worktreeRetentionHours ?? DEFAULT_WORKTREE_RETENTION_HOURS;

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
            await this.recordWorkspaceFacts(run, candidate);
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
        const delivery = this.db
          .transaction(() => {
            run.status = "failed";
            run.error = "Interrupted before the worker thread was attached.";
            run.settledAt = Date.now();
            run.queuedAt = null;
            run.queueSeq = null;
            run.lifecycleRevision += 1;
            run.statusSummary = extractOneSentenceSummary(run.error, run.title);
            run.summaryUpdatedAt = Date.now();
            return this.deliverInTx(
              run,
              `Subagent ${JSON.stringify(run.title)} (${run.id}) failed before its worker attached.`,
              retentionHours,
            );
          })
          .immediate();
        this.publishRunsChanged([run]);
        this.scheduleDrain(run.rootThreadId);
        if (delivery.batchId) {
          if (delivery.batchReady) await this.deliverBatch(delivery.batchId);
        } else {
          await this.notify(run);
        }
        return;
      }
    }

    if (run.control !== "agent") {
      await this.notify(run);
      return;
    }
    if (!isWorking(run)) {
      if (run.workspace.releasePending) {
        await this.releaseWorktree(run);
      } else if (run.cleanupPending) {
        await this.cleanup(run);
      }
      await this.notify(run);
      return;
    }

    let child;
    try {
      child = await this.bb.sdk.threads.get({ threadId: run.threadId });
    } catch (cause) {
      if (isNotFoundError(cause)) {
        const delivery = this.db
          .transaction(() => {
            run.status = "failed";
            run.error = "Worker thread deleted.";
            run.settledAt = Date.now();
            run.cleanupPending = false;
            run.settling = null;
            run.awaitingDispatch = null;
            run.awaitingDispatchKind = null;
            run.pendingResume = null;
            run.lifecycleRevision += 1;
            run.statusSummary = extractOneSentenceSummary(run.error, run.title);
            run.summaryUpdatedAt = Date.now();
            return this.deliverInTx(
              run,
              `Subagent ${JSON.stringify(run.title)} (${run.id}) failed: worker thread deleted.`,
              retentionHours,
            );
          })
          .immediate();
        this.publishRunsChanged([run]);
        this.scheduleDrain(run.rootThreadId);
        if (delivery.batchId) {
          if (delivery.batchReady) await this.deliverBatch(delivery.batchId);
        } else {
          await this.notify(run);
        }
        return;
      }
      throw cause;
    }

    if (child.deletedAt) {
      const delivery = this.db
        .transaction(() => {
          run.status = "failed";
          run.error = "Worker thread deleted.";
          run.settledAt = Date.now();
          run.cleanupPending = false;
          run.settling = null;
          run.awaitingDispatch = null;
          run.awaitingDispatchKind = null;
          run.pendingResume = null;
          run.lifecycleRevision += 1;
          run.statusSummary = extractOneSentenceSummary(run.error, run.title);
          run.summaryUpdatedAt = Date.now();
          return this.deliverInTx(
            run,
            `Subagent ${JSON.stringify(run.title)} (${run.id}) failed: worker thread deleted.`,
            retentionHours,
          );
        })
        .immediate();
      this.publishRunsChanged([run]);
      this.scheduleDrain(run.rootThreadId);
      if (delivery.batchId) {
        if (delivery.batchReady) await this.deliverBatch(delivery.batchId);
      } else {
        await this.notify(run);
      }
      return;
    }

    await this.recordWorkspaceFacts(run, child);

    // Drive a resume through `restoring` (released worktree) or crash recovery for `sending`/`queued`.
    if (run.status === "starting" && run.pendingResume) {
      const outcome = await this.advancePendingResumeLocked(run, child, retentionHours);
      if (outcome === "handled") return;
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

    if (child.status === "idle") {
      await this.settleIdle(run);
      const updated = this.get(run.id);
      if (isWorking(updated)) await this.enforceTimeout(updated);
      return;
    }
    this.idleFirstSeen.delete(run.id);
    if (child.status === "error") {
      let detail = "Worker failed; inspect its transcript.";
      if (run.workspace.environmentId) {
        try {
          const env = (await this.bb.sdk.environments.get({
            environmentId: run.workspace.environmentId,
          })) as unknown as { status?: string; statusMessage?: string | null };
          if (env.status === "error" && env.statusMessage) {
            detail = `Workspace provisioning failed: ${env.statusMessage}`;
          }
        } catch {
          // Keep generic error.
        }
      }
      await this.finish(run, "failed", detail);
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
      run.graceDeadline = Date.now() + graceMs;
      this.save(run);
      return false;
    }
    const due = run.notices.filter(at => at <= now);
    if (due.length > 0 && run.threadId && run.timeoutMs !== null) {
      run.notices = run.notices.filter(at => at > now);
      this.save(run);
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
      const inOpenBatch = Boolean(run.batchId && this.getBatchOrNull(run.batchId)?.state === "open");
      if (inOpenBatch && input.timeout === 0) {
        throw new Error("A member of an open batch requires a finite timeout.");
      }
      const timeoutSeconds =
        input.timeout ?? (inOpenBatch && settings.defaultTimeout === 0 ? 86400 : settings.defaultTimeout);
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
        run.settledAt = null;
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
        restored: false,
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
      `(json_extract(data, '$.control') = 'agent' AND (json_extract(data, '$.status') IN (${WORKING_SQL}) OR json_extract(data, '$.cleanupPending') = 1 OR json_extract(data, '$.workspace.releasePending') = 1 OR json_extract(data, '$.settling') IS NOT NULL)) OR json_array_length(data, '$.notifications') > 0`,
    );
    this.reindex(activeAndPending);

    const candidates = activeAndPending.filter(
      run =>
        !this.launching.has(run.id) &&
        ((run.control === "agent" &&
          (isWorking(run) || run.cleanupPending || run.workspace.releasePending || Boolean(run.settling))) ||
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

    // Batch safety nets: promote any open batch whose members all settled, and retry ready deliveries.
    if (!this.disposed) {
      const settings = await this.settings().catch(() => null);
      const retentionHours = settings?.worktreeRetentionHours ?? DEFAULT_WORKTREE_RETENTION_HOURS;
      const openBatches = this.queryBatches("json_extract(data, '$.state') = 'open'");
      for (const openBatch of openBatches) {
        if (this.disposed) return;
        const becameReady = this.db
          .transaction(() => {
            const fresh = this.getBatchOrNull(openBatch.id);
            return fresh ? this.batchProgressInTx(fresh, retentionHours) : false;
          })
          .immediate();
        if (becameReady) this.publishRunsChanged([openBatch]);
      }

      const readyBatches = this.queryBatches("json_extract(data, '$.state') = 'ready'");
      for (const readyBatch of readyBatches) {
        if (this.disposed) return;
        await this.deliverBatch(readyBatch.id).catch(cause =>
          this.bb.log.warn(`Subagent batch ${readyBatch.id}: ${String(cause)}`),
        );
      }

      if (settings) {
        await this.releaseExpiredWorktrees(settings);
      }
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
