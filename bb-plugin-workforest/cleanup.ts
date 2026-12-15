import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  type CleanupHistoryItem,
  type CleanupQueueItem,
  type CleanupRunResult,
  type CleanupSettings,
  type CleanupStatus,
  type ReviewWorktree,
  hostContract,
} from "./contracts.js";
import { isWithin } from "./workforest.js";

const BACKOFF_MINUTES = [5, 15, 60, 360] as const;
const MAX_ATTEMPTS = 10;
const MAX_HISTORY_ROWS = 200;
const REVIEW_CACHE_TTL_MS = 10_000;
const DELETE_REVIEW_TIMEOUT_MS = 5 * 60 * 1000;
const THREAD_PAGE_SIZE = 500;

function createHostClient(bb: BbPluginApi) {
  return bb.hosts.experimental_client({ contract: hostContract });
}
type HostClient = ReturnType<typeof createHostClient>;

interface ThreadLike {
  id: string;
  environmentId?: string | null;
  archivedAt?: number | null;
  deletedAt?: number | null;
  workEnvironmentIds?: readonly string[];
}

interface QueueRow {
  host_id: string;
  path: string;
  kind: "review";
  selector: string;
  source: string;
  due_at: number;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface HistoryRow {
  id: number;
  host_id: string;
  path: string;
  kind: "review";
  selector: string;
  outcome: string;
  detail: string | null;
  finished_at: number;
}

export interface CleanupOptions {
  now?: () => number;
}

export interface CleanupRunOptions {
  dryRun?: boolean;
  includeOrphans?: boolean;
  allUnused?: boolean;
  /** Process queued items even if their grace window has not elapsed yet. */
  forceDue?: boolean;
}

function normalizePath(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/u, "");
}

function pathsOverlap(left: string, right: string): boolean {
  const a = normalizePath(left);
  const b = normalizePath(right);
  return isWithin(a, b) || isWithin(b, a);
}

function mapQueueRow(row: QueueRow): CleanupQueueItem {
  return {
    hostId: row.host_id,
    path: row.path,
    kind: row.kind,
    selector: row.selector,
    source: row.source,
    dueAt: row.due_at,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapHistoryRow(row: HistoryRow): CleanupHistoryItem {
  return {
    id: row.id,
    hostId: row.host_id,
    path: row.path,
    kind: row.kind,
    selector: row.selector,
    outcome: row.outcome,
    detail: row.detail,
    finishedAt: row.finished_at,
  };
}

export function registerCleanup(
  bb: BbPluginApi,
  host: HostClient,
  getSettings: () => Promise<CleanupSettings>,
  options: CleanupOptions = {},
) {
  const now = options.now ?? (() => Date.now());
  const db = bb.storage.database();
  db.exec(`
    CREATE TABLE IF NOT EXISTS cleanup_tracked_paths (
      host_id TEXT NOT NULL,
      path TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (host_id, path, thread_id)
    );
    CREATE INDEX IF NOT EXISTS idx_cleanup_tracked_thread
      ON cleanup_tracked_paths (thread_id);
    CREATE TABLE IF NOT EXISTS cleanup_queue (
      host_id TEXT NOT NULL,
      path TEXT NOT NULL,
      kind TEXT NOT NULL,
      selector TEXT NOT NULL,
      source TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (host_id, path)
    );
    CREATE INDEX IF NOT EXISTS idx_cleanup_queue_due
      ON cleanup_queue (due_at);
    CREATE TABLE IF NOT EXISTS cleanup_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host_id TEXT NOT NULL,
      path TEXT NOT NULL,
      kind TEXT NOT NULL,
      selector TEXT NOT NULL,
      outcome TEXT NOT NULL,
      detail TEXT,
      finished_at INTEGER NOT NULL
    );
  `);

  const reviewCache = new Map<
    string,
    { expires: number; promise: Promise<ReviewWorktree[]> }
  >();
  const hostLocks = new Map<string, Promise<unknown>>();

  function withHostLock<T>(hostId: string, fn: () => Promise<T>): Promise<T> {
    const previous = hostLocks.get(hostId) ?? Promise.resolve();
    const next = previous.then(fn);
    const tracked = next
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (hostLocks.get(hostId) === tracked) hostLocks.delete(hostId);
      });
    hostLocks.set(hostId, tracked);
    return next;
  }

  function invalidateReviews(hostId: string) {
    reviewCache.delete(hostId);
  }

  async function cachedReviews(hostId: string): Promise<ReviewWorktree[]> {
    const cached = reviewCache.get(hostId);
    if (cached && cached.expires > now()) return cached.promise;
    const promise = host.call("reviews", null, { hostId });
    reviewCache.set(hostId, { expires: now() + REVIEW_CACHE_TTL_MS, promise });
    try {
      return await promise;
    } catch (error) {
      reviewCache.delete(hostId);
      throw error;
    }
  }

  function recordHistory(entry: {
    hostId: string;
    path: string;
    kind: "review";
    selector: string;
    outcome: string;
    detail?: string | null;
  }) {
    db.prepare(
      `INSERT INTO cleanup_history (host_id, path, kind, selector, outcome, detail, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.hostId,
      entry.path,
      entry.kind,
      entry.selector,
      entry.outcome,
      entry.detail ?? null,
      now(),
    );
    db.prepare(
      `DELETE FROM cleanup_history
       WHERE id NOT IN (
         SELECT id FROM cleanup_history ORDER BY id DESC LIMIT ?
       )`,
    ).run(MAX_HISTORY_ROWS);
  }

  async function threadEnvironments(
    thread: ThreadLike,
  ): Promise<{ hostId: string; path: string }[]> {
    const ids = new Set<string>();
    if (thread.environmentId) ids.add(thread.environmentId);
    for (const id of thread.workEnvironmentIds ?? []) {
      if (id) ids.add(id);
    }
    const results: { hostId: string; path: string }[] = [];
    for (const environmentId of ids) {
      try {
        const env = await bb.sdk.environments.get({ environmentId });
        if (env?.hostId && env?.path) {
          results.push({ hostId: env.hostId, path: normalizePath(env.path) });
        }
      } catch {
        // Ignore missing/destroyed environments during best-effort tracking.
      }
    }
    return results;
  }

  async function matchReviewWorktree(
    hostId: string,
    envPath: string,
  ): Promise<ReviewWorktree | null> {
    const reviews = await cachedReviews(hostId);
    const normalized = normalizePath(envPath);
    return (
      reviews.find((review) =>
        isWithin(normalized, normalizePath(review.path)),
      ) ?? null
    );
  }

  function cancelQueuedPath(hostId: string, path: string) {
    db.prepare(`DELETE FROM cleanup_queue WHERE host_id = ? AND path = ?`).run(
      hostId,
      normalizePath(path),
    );
  }

  function upsertTrackedPath(
    hostId: string,
    path: string,
    threadId: string,
    kind: "review",
  ) {
    db.prepare(
      `INSERT INTO cleanup_tracked_paths (host_id, path, thread_id, kind, last_seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (host_id, path, thread_id)
       DO UPDATE SET last_seen_at = excluded.last_seen_at`,
    ).run(hostId, normalizePath(path), threadId, kind, now());
  }

  function enqueueCleanup(entry: {
    hostId: string;
    path: string;
    kind: "review";
    selector: string;
    source: string;
    dueAt: number;
  }) {
    const ts = now();
    const path = normalizePath(entry.path);
    db.prepare(
      `INSERT INTO cleanup_queue (host_id, path, kind, selector, source, due_at, attempts, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
       ON CONFLICT (host_id, path) DO UPDATE SET
         selector = excluded.selector,
         source = excluded.source,
         due_at = MAX(cleanup_queue.due_at, excluded.due_at),
         attempts = 0,
         last_error = NULL,
         updated_at = excluded.updated_at`,
    ).run(
      entry.hostId,
      path,
      entry.kind,
      entry.selector,
      entry.source,
      entry.dueAt,
      ts,
      ts,
    );
  }

  async function observeThread(
    thread: ThreadLike,
    options: { cancelQueueIfLive: boolean },
  ): Promise<{ hostId: string; review: ReviewWorktree }[]> {
    const envs = await threadEnvironments(thread);
    const matched: { hostId: string; review: ReviewWorktree }[] = [];
    for (const env of envs) {
      let review: ReviewWorktree | null = null;
      try {
        review = await matchReviewWorktree(env.hostId, env.path);
      } catch {
        continue;
      }
      if (!review) continue;
      upsertTrackedPath(env.hostId, review.path, thread.id, "review");
      if (
        options.cancelQueueIfLive &&
        !thread.archivedAt &&
        !thread.deletedAt
      ) {
        cancelQueuedPath(env.hostId, review.path);
      }
      matched.push({ hostId: env.hostId, review });
    }
    return matched;
  }

  async function handleThreadActive(thread: ThreadLike): Promise<void> {
    await observeThread(thread, { cancelQueueIfLive: true });
  }

  async function handleThreadUnarchived(thread: ThreadLike): Promise<void> {
    const tracked = db
      .prepare(
        `SELECT host_id, path FROM cleanup_tracked_paths WHERE thread_id = ?`,
      )
      .all(thread.id) as { host_id: string; path: string }[];
    for (const row of tracked) {
      cancelQueuedPath(row.host_id, row.path);
    }
    await observeThread(thread, { cancelQueueIfLive: true });
  }

  async function handleThreadArchivedOrDeleted(
    thread: ThreadLike,
    source: "thread.archived" | "thread.deleted",
  ): Promise<void> {
    const observed = await observeThread(thread, { cancelQueueIfLive: false });
    const settings = await getSettings();
    if (!settings.autoCleanupReviewsOnArchive) return;

    const candidates = new Map<string, { hostId: string; path: string }>();
    for (const item of observed) {
      const normalized = normalizePath(item.review.path);
      candidates.set(`${item.hostId}\0${normalized}`, {
        hostId: item.hostId,
        path: normalized,
      });
    }
    const tracked = db
      .prepare(
        `SELECT host_id, path FROM cleanup_tracked_paths WHERE thread_id = ? AND kind = 'review'`,
      )
      .all(thread.id) as { host_id: string; path: string }[];
    for (const row of tracked) {
      const normalized = normalizePath(row.path);
      candidates.set(`${row.host_id}\0${normalized}`, {
        hostId: row.host_id,
        path: normalized,
      });
    }

    const archivedBase =
      typeof thread.archivedAt === "number" && thread.archivedAt > 0
        ? thread.archivedAt
        : now();
    const dueAt = archivedBase + settings.archiveGraceMinutes * 60_000;

    for (const candidate of candidates.values()) {
      let review: ReviewWorktree | null = null;
      try {
        review = await matchReviewWorktree(candidate.hostId, candidate.path);
      } catch {
        continue;
      }
      if (!review) continue;
      enqueueCleanup({
        hostId: candidate.hostId,
        path: review.path,
        kind: "review",
        selector: review.selector,
        source,
        dueAt,
      });
    }
  }

  async function collectProtectedPaths(hostId: string): Promise<string[]> {
    const protectedPaths: string[] = [];

    // 1. All unarchived, non-deleted BB threads on this host (fail closed on SDK error).
    const extraEnvIds = new Set<string>();
    let offset = 0;
    while (true) {
      const page = await bb.sdk.threads.list({
        hostId,
        archived: false,
        includeHidden: true,
        limit: THREAD_PAGE_SIZE,
        offset,
      });
      for (const thread of page) {
        if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
        const envPath = (thread as { environmentPath?: string | null })
          .environmentPath;
        if (typeof envPath === "string" && envPath.trim()) {
          protectedPaths.push(normalizePath(envPath));
        }
        const workEnvIds = (
          thread as { workEnvironmentIds?: readonly string[] }
        ).workEnvironmentIds;
        for (const envId of workEnvIds ?? []) {
          if (envId) extraEnvIds.add(envId);
        }
      }
      if (page.length < THREAD_PAGE_SIZE) break;
      offset += page.length;
    }

    for (const environmentId of extraEnvIds) {
      try {
        const env = await bb.sdk.environments.get({ environmentId });
        if (
          env?.hostId === hostId &&
          env.status !== "destroyed" &&
          typeof env.path === "string" &&
          env.path.trim()
        ) {
          protectedPaths.push(normalizePath(env.path));
        }
      } catch {
        // Ignore missing environments.
      }
    }

    // 2. Registered BB project source folders on this host (fail closed on SDK error).
    const projects = await bb.sdk.projects.list();
    for (const project of projects) {
      for (const source of project.sources ?? []) {
        if (
          source.hostId === hostId &&
          typeof source.path === "string" &&
          source.path.trim()
        ) {
          protectedPaths.push(normalizePath(source.path));
        }
      }
    }

    // 3. Open BB terminals on this host (best-effort; skipped if harness/build omits terminals.list).
    if (typeof bb.sdk.terminals?.list === "function") {
      try {
        const terminals = await bb.sdk.terminals.list({
          scope: { kind: "host_path", hostId },
        });
        const list = Array.isArray(terminals)
          ? terminals
          : ((terminals as { terminals?: unknown[] } | null)?.terminals ?? []);
        for (const raw of list) {
          const term = raw as { cwd?: string | null; status?: string | null };
          if (term.status === "exited" || term.status === "closed") continue;
          if (typeof term.cwd === "string" && term.cwd.trim()) {
            protectedPaths.push(normalizePath(term.cwd));
          }
        }
      } catch {
        // Best-effort only when terminals API is unavailable.
      }
    }

    return protectedPaths;
  }

  function isProtected(
    reviewPath: string,
    protectedPaths: readonly string[],
  ): boolean {
    return protectedPaths.some((item) => pathsOverlap(item, reviewPath));
  }

  async function status(hostId: string): Promise<CleanupStatus> {
    const [settings, reviews, protectedPaths] = await Promise.all([
      getSettings(),
      host.call("reviews", null, { hostId }),
      collectProtectedPaths(hostId),
    ]);
    const queueRows = db
      .prepare(
        `SELECT * FROM cleanup_queue WHERE host_id = ? ORDER BY due_at ASC`,
      )
      .all(hostId) as QueueRow[];
    const historyRows = db
      .prepare(
        `SELECT * FROM cleanup_history WHERE host_id = ? ORDER BY id DESC LIMIT 20`,
      )
      .all(hostId) as HistoryRow[];
    const queuedByPath = new Map(
      queueRows.map((row) => [normalizePath(row.path), row.due_at]),
    );
    return {
      hostId,
      settings,
      reviews: reviews.map((review) => ({
        ...review,
        inUse: isProtected(review.path, protectedPaths),
        queuedDueAt: queuedByPath.get(normalizePath(review.path)) ?? null,
      })),
      queue: queueRows.map(mapQueueRow),
      history: historyRows.map(mapHistoryRow),
    };
  }

  async function runForHost(
    hostId: string,
    runOptions: CleanupRunOptions = {},
  ): Promise<CleanupRunResult> {
    return withHostLock(hostId, async () => {
      const dryRun = runOptions.dryRun === true;
      const includeOrphans = runOptions.includeOrphans === true;
      const allUnused = runOptions.allUnused === true;
      const forceDue = runOptions.forceDue === true;
      const settings = await getSettings();

      const result: CleanupRunResult = {
        hostId,
        dryRun,
        deleted: [],
        skippedInUse: [],
        alreadyRemoved: [],
        errors: [],
      };

      const [reviews, protectedPaths] = await Promise.all([
        host.call("reviews", null, { hostId }),
        collectProtectedPaths(hostId),
      ]);
      const reviewByPath = new Map(
        reviews.map((review) => [normalizePath(review.path), review]),
      );
      const handledPaths = new Set<string>();
      const currentTs = now();

      // 1. Process queued post-archive review worktrees.
      const queueRows = (
        forceDue
          ? db
              .prepare(
                `SELECT * FROM cleanup_queue WHERE host_id = ? AND kind = 'review' ORDER BY due_at ASC`,
              )
              .all(hostId)
          : db
              .prepare(
                `SELECT * FROM cleanup_queue WHERE host_id = ? AND kind = 'review' AND due_at <= ? ORDER BY due_at ASC`,
              )
              .all(hostId, currentTs)
      ) as QueueRow[];

      let mutated = false;
      for (const row of queueRows) {
        const path = normalizePath(row.path);
        handledPaths.add(path);

        if (isProtected(path, protectedPaths)) {
          result.skippedInUse.push({ selector: row.selector, path });
          if (!dryRun) {
            db.prepare(
              `DELETE FROM cleanup_queue WHERE host_id = ? AND path = ?`,
            ).run(hostId, path);
            recordHistory({
              hostId,
              path,
              kind: "review",
              selector: row.selector,
              outcome: "skipped-in-use",
            });
          }
          continue;
        }

        const liveReview = reviewByPath.get(path);
        if (!liveReview) {
          result.alreadyRemoved.push({ selector: row.selector, path });
          if (!dryRun) {
            db.prepare(
              `DELETE FROM cleanup_queue WHERE host_id = ? AND path = ?`,
            ).run(hostId, path);
            db.prepare(
              `DELETE FROM cleanup_tracked_paths WHERE host_id = ? AND path = ?`,
            ).run(hostId, path);
            recordHistory({
              hostId,
              path,
              kind: "review",
              selector: row.selector,
              outcome: "already-removed",
            });
          }
          continue;
        }

        try {
          const outcome = await host.call(
            "deleteReview",
            { path: liveReview.path, ...(dryRun ? { dryRun: true } : {}) },
            { hostId, timeoutMs: DELETE_REVIEW_TIMEOUT_MS },
          );
          if (outcome.status === "already-removed") {
            result.alreadyRemoved.push({
              selector: liveReview.selector,
              path,
            });
            if (!dryRun) {
              db.prepare(
                `DELETE FROM cleanup_queue WHERE host_id = ? AND path = ?`,
              ).run(hostId, path);
              db.prepare(
                `DELETE FROM cleanup_tracked_paths WHERE host_id = ? AND path = ?`,
              ).run(hostId, path);
              recordHistory({
                hostId,
                path,
                kind: "review",
                selector: liveReview.selector,
                outcome: "already-removed",
              });
            }
          } else {
            result.deleted.push({
              selector: liveReview.selector,
              path,
              source: row.source,
            });
            if (!dryRun) {
              mutated = true;
              db.prepare(
                `DELETE FROM cleanup_queue WHERE host_id = ? AND path = ?`,
              ).run(hostId, path);
              db.prepare(
                `DELETE FROM cleanup_tracked_paths WHERE host_id = ? AND path = ?`,
              ).run(hostId, path);
              recordHistory({
                hostId,
                path,
                kind: "review",
                selector: liveReview.selector,
                outcome: "deleted",
                detail: row.source,
              });
            }
          }
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          result.errors.push({
            selector: liveReview.selector,
            path,
            error: message,
          });
          if (!dryRun) {
            const nextAttempts = row.attempts + 1;
            if (nextAttempts >= MAX_ATTEMPTS) {
              db.prepare(
                `DELETE FROM cleanup_queue WHERE host_id = ? AND path = ?`,
              ).run(hostId, path);
              recordHistory({
                hostId,
                path,
                kind: "review",
                selector: liveReview.selector,
                outcome: "failed",
                detail: message,
              });
            } else {
              const backoffMinutes =
                BACKOFF_MINUTES[
                  Math.min(nextAttempts - 1, BACKOFF_MINUTES.length - 1)
                ]!;
              db.prepare(
                `UPDATE cleanup_queue
                 SET attempts = ?, last_error = ?, due_at = ?, updated_at = ?
                 WHERE host_id = ? AND path = ?`,
              ).run(
                nextAttempts,
                message,
                currentTs + backoffMinutes * 60_000,
                currentTs,
                hostId,
                path,
              );
            }
          }
        }
      }

      // 2. Optional orphan sweep for unreferenced review worktrees not already in the due queue.
      if (includeOrphans || allUnused) {
        const minAgeMs = settings.reviewOrphanMinAgeDays * 86_400_000;
        for (const review of reviews) {
          const path = normalizePath(review.path);
          if (handledPaths.has(path)) continue;
          if (isProtected(path, protectedPaths)) {
            result.skippedInUse.push({ selector: review.selector, path });
            continue;
          }
          if (!allUnused && currentTs - review.createdAtMs < minAgeMs) {
            continue;
          }
          try {
            const outcome = await host.call(
              "deleteReview",
              { path: review.path, ...(dryRun ? { dryRun: true } : {}) },
              { hostId, timeoutMs: DELETE_REVIEW_TIMEOUT_MS },
            );
            if (outcome.status === "already-removed") {
              result.alreadyRemoved.push({ selector: review.selector, path });
            } else {
              const source = allUnused ? "manual-sweep" : "orphan-sweep";
              result.deleted.push({
                selector: review.selector,
                path,
                source,
              });
              if (!dryRun) {
                mutated = true;
                db.prepare(
                  `DELETE FROM cleanup_queue WHERE host_id = ? AND path = ?`,
                ).run(hostId, path);
                db.prepare(
                  `DELETE FROM cleanup_tracked_paths WHERE host_id = ? AND path = ?`,
                ).run(hostId, path);
                recordHistory({
                  hostId,
                  path,
                  kind: "review",
                  selector: review.selector,
                  outcome: "deleted",
                  detail: source,
                });
              }
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            result.errors.push({
              selector: review.selector,
              path,
              error: message,
            });
          }
        }
      }

      if (mutated) {
        invalidateReviews(hostId);
        bb.realtime.publish("changed", { hostId });
      }
      return result;
    });
  }

  async function sweepDueQueues(): Promise<void> {
    const settings = await getSettings();
    if (!settings.autoCleanupReviewsOnArchive) return;
    const dueHosts = db
      .prepare(
        `SELECT DISTINCT host_id FROM cleanup_queue WHERE kind = 'review' AND due_at <= ?`,
      )
      .all(now()) as { host_id: string }[];
    if (dueHosts.length === 0) return;

    const hosts = await bb.sdk.hosts.list();
    const connected = new Set(
      hosts.filter((h) => h.status === "connected").map((h) => h.id),
    );
    for (const row of dueHosts) {
      if (!connected.has(row.host_id)) continue;
      try {
        await runForHost(row.host_id);
      } catch (error) {
        bb.log.warn(
          `Workforest review cleanup failed on ${row.host_id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async function sweepOrphans(): Promise<void> {
    const settings = await getSettings();
    if (settings.reviewOrphanSweepMode !== "auto") return;
    const hosts = await bb.sdk.hosts.list();
    for (const candidate of hosts) {
      if (candidate.status !== "connected") continue;
      if ((candidate as { type?: string }).type === "ephemeral") continue;
      try {
        await runForHost(candidate.id, { includeOrphans: true });
      } catch (error) {
        bb.log.warn(
          `Workforest review orphan sweep failed on ${candidate.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  bb.events.on("thread.active", ({ thread }) => {
    void handleThreadActive(thread).catch((error) =>
      bb.log.warn(
        `Workforest thread tracking failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  });
  bb.events.on("thread.unarchived", ({ thread }) => {
    void handleThreadUnarchived(thread).catch((error) =>
      bb.log.warn(
        `Workforest unarchive cancel failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  });
  bb.events.on("thread.archived", ({ thread }) => {
    void handleThreadArchivedOrDeleted(thread, "thread.archived").catch(
      (error) =>
        bb.log.warn(
          `Workforest archive cleanup enqueue failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
    );
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    void handleThreadArchivedOrDeleted(thread, "thread.deleted").catch(
      (error) =>
        bb.log.warn(
          `Workforest delete cleanup enqueue failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
    );
  });

  bb.background.schedule("review-cleanup-queue", "*/5 * * * *", () =>
    sweepDueQueues(),
  );
  bb.background.schedule("review-orphan-sweep", "17 3 * * *", () =>
    sweepOrphans(),
  );

  return {
    status,
    runForHost,
    sweepDueQueues,
    sweepOrphans,
  };
}
