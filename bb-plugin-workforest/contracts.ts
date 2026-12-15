import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const id = z.string().min(1).max(200);
export const selector = z
  .string()
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.+#-]*\/[a-zA-Z0-9_][a-zA-Z0-9_.+#-]*$/);
export const slug = z
  .string()
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const absolutePath = z.string().max(16384).startsWith("/");
export const entrySchema = z.object({
  selector,
  type: z.enum(["worktree", "template-workspace", "adhoc-workspace"]),
  groupName: z.string(),
  changeName: z.string(),
  path: absolutePath,
  state: z.string(),
  repository: z.string().optional(),
  repos: z.array(z.string()).optional(),
  modifiedAtMs: z.number(),
});
export const inventorySchema = z.object({
  workspaces: z.array(entrySchema),
  repositories: z.array(entrySchema),
});
export const repositorySchema = z.object({
  name: z.string(),
  path: absolutePath,
  branch: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  state: z.string(),
  dirty: z.object({ total: z.number() }),
  ahead: z.number().nullable(),
  behind: z.number().nullable(),
  integrated: z.boolean().nullable(),
  setup: z
    .object({
      status: z.string(),
      step: z.string().optional(),
      message: z.string().optional(),
    })
    .nullable(),
});
export const taskSchema = z.object({
  selector: z.string(),
  parentRepo: z.string(),
  slug: z.string(),
  branch: z.string(),
  path: absolutePath,
  state: z.string(),
  merged: z.boolean().nullable(),
});
export const detailSchema = z.object({
  selector,
  path: absolutePath,
  repositories: z.array(repositorySchema),
  tasks: z.array(taskSchema),
});
export const templateSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_+.-]*$/),
  repositories: z.array(z.string()),
  config: z.object({ description: z.string().optional() }),
});
export const targetSchema = z.object({ hostId: id, selector });
export const checkoutSchema = targetSchema.extend({ path: absolutePath });
export const operationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("create"),
      name: slug,
      sources: z
        .array(
          z
            .string()
            .regex(
              /^(?:@[a-zA-Z0-9][a-zA-Z0-9_+.-]*|[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)$/,
            ),
        )
        .min(1)
        .max(20),
    })
    .strict(),
  z
    .object({
      kind: z.literal("task"),
      selector,
      repository: z.string().min(1).max(200),
      name: slug,
      setup: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal("retry"), selector }).strict(),
]);
export const jobSchema = z.object({
  id,
  label: z.string(),
  state: z.enum(["running", "succeeded", "failed"]),
  output: z.string(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});
export const previewSchema = z.object({
  selector,
  path: absolutePath,
  blocked: z.boolean(),
  blockers: z.array(
    z.object({ message: z.string(), suggestion: z.string().optional() }),
  ),
  notes: z.array(z.string()),
});
export const sourceSchema = z.object({
  id,
  kind: z.enum(["template", "repository"]),
  name: id,
  source: id,
  path: absolutePath,
  description: z.string().optional(),
});
export type WorkforestSource = z.infer<typeof sourceSchema>;
export const reviewWorktreeSchema = z.object({
  selector: z.string().min(1).max(200),
  owner: z.string().min(1).max(200),
  repo: z.string().min(1).max(200),
  prNumber: z.number().int().positive(),
  path: absolutePath,
  branch: z.string().nullable(),
  createdAtMs: z.number(),
});
export type ReviewWorktree = z.infer<typeof reviewWorktreeSchema>;
export const cleanupKindSchema = z.enum(["review", "worktree", "workspace"]);
export type CleanupKind = z.infer<typeof cleanupKindSchema>;
export const protectedReasonSchema = z.enum([
  "default-branch",
  "project-source",
  "stale",
]);
export type ProtectedReason = z.infer<typeof protectedReasonSchema>;
export const deleteReviewResultSchema = z.object({
  status: z.enum(["deleted", "dry-run", "already-removed"]),
  selector: z.string().min(1).max(200),
  path: absolutePath,
});
export type DeleteReviewResult = z.infer<typeof deleteReviewResultSchema>;
export const deleteEntryResultSchema = z.object({
  status: z.enum([
    "deleted",
    "dry-run",
    "blocked",
    "protected",
    "already-removed",
  ]),
  selector,
  path: absolutePath,
  blockers: z.array(z.string()),
  protectedReason: protectedReasonSchema.optional(),
});
export type DeleteEntryResult = z.infer<typeof deleteEntryResultSchema>;
export const cleanupSettingsSchema = z.object({
  autoCleanupReviewsOnArchive: z.boolean(),
  autoCleanupWorkspacesOnArchive: z.boolean(),
  archiveGraceMinutes: z.number().int().min(0).max(10080),
  retryUnmergedDays: z.number().int().min(0).max(90),
  reviewOrphanSweepMode: z.enum(["off", "preview", "auto"]),
  reviewOrphanMinAgeDays: z.number().int().min(0).max(365),
  workspaceOrphanSweepMode: z.enum(["off", "preview", "auto"]),
  workspaceOrphanMinAgeDays: z.number().int().min(0).max(365),
});
export type CleanupSettings = z.infer<typeof cleanupSettingsSchema>;
export const cleanupQueueItemSchema = z.object({
  hostId: id,
  path: absolutePath,
  kind: cleanupKindSchema,
  selector: z.string().min(1).max(200),
  source: z.string().min(1).max(80),
  dueAt: z.number(),
  attempts: z.number().int().nonnegative(),
  blockedAttempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CleanupQueueItem = z.infer<typeof cleanupQueueItemSchema>;
export const cleanupHistoryItemSchema = z.object({
  id: z.number().int().positive(),
  hostId: id,
  path: absolutePath,
  kind: cleanupKindSchema,
  selector: z.string().min(1).max(200),
  outcome: z.string().min(1).max(80),
  detail: z.string().nullable(),
  finishedAt: z.number(),
});
export type CleanupHistoryItem = z.infer<typeof cleanupHistoryItemSchema>;
export const cleanupReviewStatusSchema = reviewWorktreeSchema.extend({
  inUse: z.boolean(),
  queuedDueAt: z.number().nullable(),
});
export const cleanupEntryStatusSchema = z.object({
  selector,
  kind: z.enum(["worktree", "workspace"]),
  type: entrySchema.shape.type,
  groupName: z.string(),
  changeName: z.string(),
  path: absolutePath,
  state: z.string(),
  modifiedAtMs: z.number(),
  inUse: z.boolean(),
  protectedReason: protectedReasonSchema.nullable(),
  queuedDueAt: z.number().nullable(),
  lastBlocker: z.string().nullable(),
});
export type CleanupEntryStatus = z.infer<typeof cleanupEntryStatusSchema>;
export const cleanupStatusSchema = z.object({
  hostId: id,
  settings: cleanupSettingsSchema,
  reviews: z.array(cleanupReviewStatusSchema),
  entries: z.array(cleanupEntryStatusSchema),
  queue: z.array(cleanupQueueItemSchema),
  history: z.array(cleanupHistoryItemSchema),
});
export type CleanupStatus = z.infer<typeof cleanupStatusSchema>;
export const cleanupRunResultSchema = z.object({
  hostId: id,
  dryRun: z.boolean(),
  deleted: z.array(
    z.object({
      kind: cleanupKindSchema,
      selector: z.string(),
      path: absolutePath,
      source: z.string(),
    }),
  ),
  blocked: z.array(
    z.object({
      kind: cleanupKindSchema,
      selector: z.string(),
      path: absolutePath,
      blockers: z.array(z.string()),
    }),
  ),
  skippedInUse: z.array(
    z.object({
      kind: cleanupKindSchema,
      selector: z.string(),
      path: absolutePath,
    }),
  ),
  skippedProtected: z.array(
    z.object({
      kind: cleanupKindSchema,
      selector: z.string(),
      path: absolutePath,
      reason: protectedReasonSchema,
    }),
  ),
  alreadyRemoved: z.array(
    z.object({
      kind: cleanupKindSchema,
      selector: z.string(),
      path: absolutePath,
    }),
  ),
  errors: z.array(
    z.object({
      kind: cleanupKindSchema,
      selector: z.string(),
      path: absolutePath,
      error: z.string(),
    }),
  ),
});
export type CleanupRunResult = z.infer<typeof cleanupRunResultSchema>;
export const hostContract = defineRpcContract({
  sources: { input: z.null(), output: z.array(sourceSchema) },
  ensureSource: { input: z.object({ sourceId: id }), output: sourceSchema },
  inventory: { input: z.null(), output: inventorySchema },
  reviews: { input: z.null(), output: z.array(reviewWorktreeSchema) },
  canonicalizePaths: {
    input: z.object({ paths: z.array(absolutePath).max(4000) }).strict(),
    output: z.record(z.string(), absolutePath),
  },
  deleteReview: {
    input: z
      .object({
        path: absolutePath,
        dryRun: z.boolean().optional(),
      })
      .strict(),
    output: deleteReviewResultSchema,
  },
  deleteEntry: {
    input: z
      .object({
        selector,
        path: absolutePath,
        dryRun: z.boolean().optional(),
      })
      .strict(),
    output: deleteEntryResultSchema,
  },
  createEnvironment: {
    input: z
      .object({
        name: slug,
        source: z.string().min(1).max(200),
      })
      .strict(),
    output: z.object({ path: absolutePath, selector }),
  },
  createTask: {
    input: z
      .object({ selector, repository: id, name: slug, setup: z.boolean() })
      .strict(),
    output: z.object({ path: absolutePath, branch: z.string() }),
  },
  templates: { input: z.null(), output: z.array(templateSchema) },
  detail: { input: z.object({ selector }), output: detailSchema },
  logs: {
    input: z.object({ selector }),
    output: z.object({ text: z.string() }),
  },
  start: { input: operationSchema, output: jobSchema },
  jobs: { input: z.null(), output: z.array(jobSchema) },
  preview: { input: z.object({ selector }), output: previewSchema },
});
export const bootstrapSchema = z.object({
  hosts: z.array(z.object({ id, name: z.string(), status: z.string() })),
  projects: z.array(
    z.object({
      id,
      name: z.string(),
      sources: z.array(z.object({ hostId: id, path: z.string() })),
    }),
  ),
});
export const rpcContract = defineRpcContract({
  sources: { input: z.object({ hostId: id }), output: z.array(sourceSchema) },
  sourceProject: {
    input: z.object({ hostId: id, sourceId: id }),
    output: z.object({ projectId: id }),
  },
  projectSource: {
    input: z.object({ hostId: id, projectId: id }),
    output: sourceSchema.nullable(),
  },
  projectSources: {
    input: z.object({ hostId: id, projectId: id }),
    output: z.array(sourceSchema),
  },
  bootstrap: { input: z.null(), output: bootstrapSchema },
  project: {
    input: targetSchema.extend({ path: absolutePath.optional() }),
    output: z.object({ projectId: id, path: absolutePath }),
  },
  inventory: { input: z.object({ hostId: id }), output: inventorySchema },
  templates: {
    input: z.object({ hostId: id }),
    output: z.array(templateSchema),
  },
  detail: { input: targetSchema, output: detailSchema },
  logs: { input: targetSchema, output: z.object({ text: z.string() }) },
  start: {
    input: z.object({ hostId: id, operation: operationSchema }),
    output: jobSchema,
  },
  jobs: { input: z.object({ hostId: id }), output: z.array(jobSchema) },
  preview: { input: targetSchema, output: previewSchema },
  cleanupStatus: {
    input: z.object({ hostId: id }).strict(),
    output: cleanupStatusSchema,
  },
  runCleanup: {
    input: z
      .object({
        hostId: id,
        dryRun: z.boolean().optional(),
        includeOrphans: z.boolean().optional(),
        allUnused: z.boolean().optional(),
        forceDue: z.boolean().optional(),
        kinds: z.array(cleanupKindSchema).min(1).optional(),
        selector: z.string().trim().min(1).max(200).optional(),
      })
      .strict(),
    output: cleanupRunResultSchema,
  },
  context: {
    input: z.object({ threadId: id }),
    output: z
      .object({
        hostId: id,
        entry: entrySchema.nullable(),
        path: z.string().nullable(),
      })
      .nullable(),
  },
});
export type Entry = z.infer<typeof entrySchema>;
export type Inventory = z.infer<typeof inventorySchema>;
export type Detail = z.infer<typeof detailSchema>;
export type Bootstrap = z.infer<typeof bootstrapSchema>;
export type Job = z.infer<typeof jobSchema>;
export type Operation = z.infer<typeof operationSchema>;
export type Template = z.infer<typeof templateSchema>;
export type Preview = z.infer<typeof previewSchema>;
