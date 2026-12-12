import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const MAX_BATCH_SIZE = 16;

export const createInput = z.object({
  task: z.string().trim().min(1).max(32000),
  title: z.string().trim().min(1).max(120).optional(),
  provider: z.string().trim().min(1).max(80).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  reasoningLevel: z.string().trim().min(1).max(40).optional(),
  timeout: z.number().int().min(0).max(86400).optional(),
  directory: z.string().trim().min(1).max(4096).optional(),
  worktree: z.boolean().optional(),
  baseBranch: z.string().trim().min(1).max(255).optional(),
}).strict();

export const batchMemberInput = createInput;

export const batchInput = z.object({
  title: z.string().trim().min(1).max(120),
  tasks: z.array(batchMemberInput).min(2).max(MAX_BATCH_SIZE),
  provider: z.string().trim().min(1).max(80).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  reasoningLevel: z.string().trim().min(1).max(40).optional(),
  timeout: z.number().int().min(1).max(86400).optional(),
  directory: z.string().trim().min(1).max(4096).optional(),
  worktree: z.boolean().optional(),
  baseBranch: z.string().trim().min(1).max(255).optional(),
}).strict();

export const statusInput = z
  .object({
    id: z.string().min(1).optional(),
    batch: z.string().min(1).optional(),
  })
  .strict()
  .refine(input => !(input.id && input.batch), {
    message: "Pass either id or batch, not both.",
  });

export const killInput = z
  .object({
    id: z.string().min(1).optional(),
    batch: z.string().min(1).optional(),
    reason: z.string().max(1000).optional(),
    removeWorktree: z.boolean().optional(),
  })
  .strict()
  .refine(input => !(input.id && input.batch), {
    message: "Pass either id or batch, not both.",
  });

export const settledStatusSchema = z.enum(["completed", "failed", "killed", "timed-out"]);

export const launchTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reuse"), environmentId: z.string() }),
  z.object({ type: z.literal("directory"), hostId: z.string(), path: z.string() }),
  z.object({ type: z.literal("worktree"), hostId: z.string(), baseBranch: z.string() }),
]);

export type LaunchTarget = z.output<typeof launchTargetSchema>;

export const workspaceSchema = z.object({
  mode: z.enum(["shared", "directory", "worktree"]),
  requestedPath: z.string().nullable().default(null),
  baseBranch: z.string().nullable().default(null),
  hostId: z.string().nullable().default(null),
  environmentId: z.string().nullable().default(null),
  path: z.string().nullable().default(null),
  branchName: z.string().nullable().default(null),
  releasedAt: z.number().nullable().default(null),
  /** True while an explicit or timer-driven worktree archive/release is in flight or awaiting retry. */
  releasePending: z.boolean().default(false),
  /** Set once when automatic retention deferred release because the worktree was dirty or unreadable. */
  retentionDeferredAt: z.number().nullable().default(null),
});

export type RunWorkspace = z.output<typeof workspaceSchema>;

const defaultWorkspace = (): RunWorkspace => ({
  mode: "shared",
  requestedPath: null,
  baseBranch: null,
  hostId: null,
  environmentId: null,
  path: null,
  branchName: null,
  releasedAt: null,
  releasePending: false,
  retentionDeferredAt: null,
});

const rawRunSchema = z.object({
  id: z.string(),
  ownerThreadId: z.string(),
  rootThreadId: z.string(),
  threadId: z.string().nullable(),
  title: z.string(),
  task: z.string(),
  depth: z.number(),
  providerId: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  /** Model string as the caller passed it; null when inherited. */
  requestedModel: z.string().nullable().default(null),
  reasoningLevel: z.string().nullable().default(null),
  /** Adjustments made while resolving execution options, e.g. a dropped service tier or lowered permission mode. */
  executionNotes: z.array(z.string()).default([]),
  statusSummary: z.string().default(""),
  summaryUpdatedAt: z.number().default(0),
  /** Fingerprint of the output excerpt last summarized, persisted across reloads. */
  summaryFingerprint: z.string().nullable().default(null),
  /** Monotonic counter bumped on every lifecycle state transition to reject stale summary commits. */
  lifecycleRevision: z.number().default(0),
  createdAt: z.number(),
  /** When the run last entered the queue; null if it never queued. */
  queuedAt: z.number().nullable().default(null),
  /** Durable monotonic enqueue sequence allocated inside SQLite for restart-safe FIFO order. */
  queueSeq: z.number().nullable().default(null),
  /** Computed dynamically on read (list/status) from the full root queue; not relied on from disk. */
  queuePosition: z.number().nullable().optional(),
  /** When the run last left the queue and took a working slot. */
  admittedAt: z.number().nullable().default(null),
  /** When the run last settled into a terminal status. */
  settledAt: z.number().nullable().default(null),
  deadline: z.number().nullable(),
  /** The budget the deadline was computed from; null when unlimited. */
  timeoutMs: z.number().nullable().default(null),
  /** Set while winding down: when the worker is hard-stopped if it has not finished. */
  graceDeadline: z.number().nullable().default(null),
  /** Heads-up notice times not yet sent to the worker. */
  notices: z.array(z.number()).default([]),
  resumeCount: z.number().default(0),
  status: z.enum(["queued", "starting", "running", "winding-down", "completed", "failed", "killed", "timed-out"]),
  control: z.enum(["agent", "user", "returned"]),
  output: z.string(),
  error: z.string().nullable(),
  notifications: z.array(z.string()),
  cleanupPending: z.boolean(),
  /** Batch membership when created via `subagent_batch`. */
  batchId: z.string().nullable().default(null),
  batchIndex: z.number().nullable().default(null),
  /** Workspace placement and runtime facts for this worker. */
  workspace: workspaceSchema.default(defaultWorkspace),
  /** Spawn parameters captured at create, so a queued run starts with the settings it was created under. */
  launch: z
    .object({
      projectId: z.string(),
      environmentId: z.string(),
      permissionMode: z.string(),
      serviceTier: z.string().nullable(),
      target: launchTargetSchema.optional(),
    })
    .nullable()
    .default(null),
  /** Set while a resume is queued, restoring a released worktree, or being delivered. */
  pendingResume: z
    .object({
      previous: settledStatusSchema,
      message: z.string().nullable(),
      attemptId: z.string().optional(),
      baselineSeq: z.number().nullable().default(null),
      phase: z.enum(["queued", "restoring", "sending"]).default("queued"),
      restored: z.boolean().default(false),
    })
    .nullable()
    .default(null),
  /** Recoverable settlement phase while stop/harvest/summarize runs before releasing the slot. */
  settling: z
    .object({
      targetStatus: settledStatusSchema,
      error: z.string().nullable(),
    })
    .nullable()
    .default(null),
  /** Exact BB queued-message row ID holding this worker's latest message while BB has not dispatched it. */
  awaitingDispatch: z.string().nullable().default(null),
  /** Kind of held message tracked by `awaitingDispatch`, so cancellation handles each cleanly. */
  awaitingDispatchKind: z.enum(["start", "resume", "restatement", "batch-report"]).nullable().default(null),
  spawnAttempts: z.number().default(0),
  /** Event sequence the current dispatch started after; omitted legacy resumed rows normalize to null (latest turn only). */
  sinceSeq: z.number().nullable().optional(),
  /** How the delivered output was chosen from the worker's turns. */
  outputCheck: z
    .object({
      source: z.enum(["final", "recovered", "combined", "none", "final-only"]),
      final: z.enum(["ok", "empty", "stub", "garbled"]),
      originalLength: z.number(),
      truncated: z.boolean(),
    })
    .nullable()
    .default(null),
  /** One-line caution delivered on the completion header, e.g. an empty or garbled final reply. */
  outputWarning: z.string().nullable().default(null),
  /** Set while an idle worker is expected to start another turn on its own (or waiting on a child batch). */
  continuation: z
    .object({
      reason: z.enum(["environment-directory", "queued-message", "active", "batch"]),
      turnId: z.string().nullable(),
      detail: z.string().nullable(),
      since: z.number(),
    })
    .nullable()
    .default(null),
  /** Whether the worker has already been asked once to restate a missing report in this dispatch. */
  restatementRequested: z.boolean().default(false),
});

export const runSchema = rawRunSchema.transform(run => ({
  ...run,
  sinceSeq: run.sinceSeq === undefined ? (run.resumeCount > 0 ? null : 0) : run.sinceSeq,
  launch: run.launch
    ? {
        ...run.launch,
        target: run.launch.target ?? ({ type: "reuse", environmentId: run.launch.environmentId } as LaunchTarget),
      }
    : null,
}));

export type Run = z.output<typeof runSchema>;

export const batchMemberOutcomeSchema = z.enum(["completed", "failed", "timed-out", "killed", "detached"]);

export const batchMemberStateSchema = z.object({
  id: z.string(),
  threadId: z.string().nullable(),
  status: z.string(),
  control: z.string(),
});

export const batchSchema = z.object({
  id: z.string(),
  ownerThreadId: z.string(),
  rootThreadId: z.string(),
  title: z.string(),
  memberIds: z.array(z.string()).min(1).max(MAX_BATCH_SIZE),
  createdAt: z.number(),
  state: z.enum(["open", "ready", "delivered", "abandoned"]),
  readyAt: z.number().nullable().default(null),
  deliveredAt: z.number().nullable().default(null),
  deliveredTo: z.string().nullable().default(null),
  /** Frozen member outcomes captured when the batch closes at `ready`. */
  memberOutcomes: z.record(z.string(), batchMemberOutcomeSchema).nullable().default(null),
  envelope: z.string().nullable().default(null),
  envelopeDigest: z.string().nullable().default(null),
  deliveryAttempts: z.number().default(0),
  lastError: z.string().nullable().default(null),
});

export type Batch = z.output<typeof batchSchema>;

export const batchSummarySchema = batchSchema.omit({ envelope: true }).extend({
  /** Lightweight current member states (including detached & queued members) populated dynamically by `list`. */
  members: z.array(batchMemberStateSchema).optional(),
});
export type BatchSummary = z.output<typeof batchSummarySchema>;

const target = z.object({ id: z.string().min(1) }).strict();

export const resumeInput = z.object({
  id: z.string().min(1),
  message: z.string().trim().min(1).max(8000).optional(),
  timeout: z.number().int().min(0).max(86400).optional(),
}).strict();

export const rpcContract = defineRpcContract({
  list: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({
      runs: z.array(runSchema),
      batches: z.array(batchSummarySchema).default([]),
    }),
  },
  detach: {
    input: target,
    output: z.object({ threadId: z.string() }),
  },
});
