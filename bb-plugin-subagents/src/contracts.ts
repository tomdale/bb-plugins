import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const createInput = z.object({
  task: z.string().trim().min(1).max(32000),
  title: z.string().trim().min(1).max(120).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  reasoningLevel: z.string().trim().min(1).max(40).optional(),
  timeout: z.number().int().min(0).max(86400).optional(),
}).strict();

export const settledStatusSchema = z.enum(["completed", "failed", "killed", "timed-out"]);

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
  reasoningLevel: z.string().nullable().default(null),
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
  /** Spawn parameters captured at create, so a queued run starts with the settings it was created under. */
  launch: z
    .object({
      projectId: z.string(),
      environmentId: z.string(),
      permissionMode: z.string(),
      serviceTier: z.string().nullable(),
    })
    .nullable()
    .default(null),
  /** Set while a resume is queued or being delivered; `previous` is the settled status to restore on cancel. */
  pendingResume: z
    .object({
      previous: settledStatusSchema,
      message: z.string().nullable(),
      attemptId: z.string().optional(),
      baselineSeq: z.number().nullable().default(null),
      phase: z.enum(["queued", "sending"]).default("queued"),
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
  awaitingDispatchKind: z.enum(["start", "resume", "restatement"]).nullable().default(null),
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
  /** Set while an idle worker is expected to start another turn on its own. */
  continuation: z
    .object({
      reason: z.enum(["environment-directory", "queued-message", "active"]),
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
}));

export type Run = z.output<typeof runSchema>;

const target = z.object({ id: z.string().min(1) }).strict();

export const resumeInput = z.object({
  id: z.string().min(1),
  message: z.string().trim().min(1).max(8000).optional(),
  timeout: z.number().int().min(0).max(86400).optional(),
}).strict();

export const rpcContract = defineRpcContract({
  list: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({ runs: z.array(runSchema) }),
  },
  detach: {
    input: target,
    output: z.object({ threadId: z.string() }),
  },
});
