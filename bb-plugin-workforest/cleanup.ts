import { posix } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  type CleanupEntryStatus,
  type CleanupHistoryItem,
  type CleanupKind,
  type CleanupQueueItem,
  type CleanupRunResult,
  type CleanupSettings,
  type CleanupStatus,
  type Entry,
  type Inventory,
  type ReviewWorktree,
  hostContract,
} from "./contracts.js";
import { isProtectedChangeName, isWithin } from "./workforest.js";

const ALL_CLEANUP_KINDS: readonly CleanupKind[] = [
  "review",
  "worktree",
  "workspace",
];
const BACKOFF_MINUTES = [5, 15, 60, 360] as const;
const BLOCKED_RETRY_MINUTES = [60, 360] as const;
const MAX_ATTEMPTS = 10;
const MAX_HISTORY_ROWS = 200;
const DISCOVERY_CACHE_TTL_MS = 10_000;
const DELETE_REVIEW_TIMEOUT_MS = 5 * 60 * 1000;
const DELETE_ENTRY_TIMEOUT_MS = 6 * 60 * 1000;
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
  kind: CleanupKind;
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
  kind: CleanupKind;
  selector: string;
  outcome: string;
  detail: string | null;
  finished_at: number;
}

interface ProtectedState {
  livePaths: string[];
  projectSources: string[];
}

export interface CleanupOptions {
  now?: () => number;
  onMutated?: (hostId: string) => void;
}

export interface CleanupRunOptions {
  dryRun?: boolean;
  includeOrphans?: boolean;
  allUnused?: boolean;
  /** Process queued items even if their grace window has not elapsed yet. */
  forceDue?: boolean;
  kinds?: readonly CleanupKind[];
  selector?: string;
}

function normalizePath(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/u, "");
}

function entryCleanupKind(
  entry: Pick<Entry, "type">,
): "worktree" | "workspace" {
  return entry.type === "worktree" ? "worktree" : "workspace";
}

function siblingTasksRoot(entry: Pick<Entry, "path" | "changeName">): string {
  return posix.join(
    posix.dirname(normalizePath(entry.path)),
    "_tasks",
    entry.changeName,
  );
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
  const inventoryCache = new Map<
    string,
    { expires: number; promise: Promise<Inventory> }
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

  function invalidateHostCaches(hostId: string) {
    reviewCache.delete(hostId);
    inventoryCache.delete(hostId);
    options.onMutated?.(hostId);
  }

  async function cachedReviews(hostId: string): Promise<ReviewWorktree[]> {
    const cached = reviewCache.get(hostId);
    if (cached && cached.expires > now()) return cached.promise;
    const promise = host.call("reviews", null, { hostId });
    reviewCache.set(hostId, {
      expires: now() + DISCOVERY_CACHE_TTL_MS,
      promise,
    });
    try {
      return await promise;
    } catch (error) {
      reviewCache.delete(hostId);
      throw error;
    }
  }

  async function cachedInventory(hostId: string): Promise<Inventory> {
    const cached = inventoryCache.get(hostId);
    if (cached && cached.expires > now()) return cached.promise;
    const promise = host.call("inventory", null, { hostId });
    inventoryCache.set(hostId, {
      expires: now() + DISCOVERY_CACHE_TTL_MS,
      promise,
    });
    try {
      return await promise;
    } catch (error) {
      inventoryCache.delete(hostId);
      throw error;
    }
  }

  function recordHistory(entry: {
    hostId: string;
    path: string;
    kind: CleanupKind;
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

  async function matchWorkforestEntry(
    hostId: string,
    envPath: string,
  ): Promise<Entry | null> {
    const inv = await cachedInventory(hostId);
    const normalized = normalizePath(envPath);
    const entries = [...inv.repositories, ...inv.workspaces].sort(
      (a, b) => b.path.length - a.path.length,
    );
    const matched =
      entries.find((entry) =>
        isWithin(normalized, normalizePath(entry.path)),
      ) ?? null;
    if (!matched || isProtectedChangeName(matched.changeName)) return null;
    return matched;
  }

  function cancelQueuedPath(hostId: string, path: string) {
    db.prepare(`DELETE FROM cleanup_queue WHERE host_id = ? AND path = ?`).run(
      hostId,
      normalizePath(path),
    );
  }

  function clearPathTracking(hostId: string, path: string) {
    const normalized = normalizePath(path);
    db.prepare(`DELETE FROM cleanup_queue WHERE host_id = ? AND path = ?`).run(
      hostId,
      normalized,
    );
    db.prepare(
      `DELETE FROM cleanup_tracked_paths WHERE host_id = ? AND path = ?`,
    ).run(hostId, normalized);
  }

  function upsertTrackedPath(
    hostId: string,
    path: string,
    threadId: string,
    kind: CleanupKind,
  ) {
    db.prepare(
      `INSERT INTO cleanup_tracked_paths (host_id, path, thread_id, kind, last_seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (host_id, path, thread_id)
       DO UPDATE SET kind = excluded.kind, last_seen_at = excluded.last_seen_at`,
    ).run(hostId, normalizePath(path), threadId, kind, now());
  }

  function enqueueCleanup(entry: {
    hostId: string;
    path: string;
    kind: CleanupKind;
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
         kind = excluded.kind,
         selector = excluded.selector,
         source = excluded.source,
         due_at = MAX(cleanup_queue.due_at, excluded.due_at),
         attempts = 0,
         last_error = NULL,
         created_at = excluded.created_at,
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
  ): Promise<{ hostId: string; path: string; kind: CleanupKind }[]> {
    const envs = await threadEnvironments(thread);
    const matched: { hostId: string; path: string; kind: CleanupKind }[] = [];
    for (const env of envs) {
      let review: ReviewWorktree | null = null;
      try {
        review = await matchReviewWorktree(env.hostId, env.path);
      } catch {
        review = null;
      }
      if (review) {
        upsertTrackedPath(env.hostId, review.path, thread.id, "review");
        if (
          options.cancelQueueIfLive &&
          !thread.archivedAt &&
          !thread.deletedAt
        ) {
          cancelQueuedPath(env.hostId, review.path);
        }
        matched.push({
          hostId: env.hostId,
          path: normalizePath(review.path),
          kind: "review",
        });
        continue;
      }

      let entry: Entry | null = null;
      try {
        entry = await matchWorkforestEntry(env.hostId, env.path);
      } catch {
        entry = null;
      }
      if (!entry) continue;
      const kind = entryCleanupKind(entry);
      upsertTrackedPath(env.hostId, entry.path, thread.id, kind);
      if (
        options.cancelQueueIfLive &&
        !thread.archivedAt &&
        !thread.deletedAt
      ) {
        cancelQueuedPath(env.hostId, entry.path);
      }
      matched.push({
        hostId: env.hostId,
        path: normalizePath(entry.path),
        kind,
      });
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
    if (
      !settings.autoCleanupReviewsOnArchive &&
      !settings.autoCleanupWorkspacesOnArchive
    ) {
      return;
    }

    const candidates = new Map<
      string,
      { hostId: string; path: string; kind: CleanupKind }
    >();
    for (const item of observed) {
      candidates.set(`${item.hostId}\0${item.path}`, item);
    }
    const tracked = db
      .prepare(
        `SELECT host_id, path, kind FROM cleanup_tracked_paths WHERE thread_id = ?`,
      )
      .all(thread.id) as { host_id: string; path: string; kind: CleanupKind }[];
    for (const row of tracked) {
      const normalized = normalizePath(row.path);
      candidates.set(`${row.host_id}\0${normalized}`, {
        hostId: row.host_id,
        path: normalized,
        kind: row.kind,
      });
    }

    const archivedBase =
      typeof thread.archivedAt === "number" && thread.archivedAt > 0
        ? thread.archivedAt
        : now();
    const dueAt = archivedBase + settings.archiveGraceMinutes * 60_000;

    for (const candidate of candidates.values()) {
      if (candidate.kind === "review") {
        if (!settings.autoCleanupReviewsOnArchive) continue;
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
        continue;
      }

      if (!settings.autoCleanupWorkspacesOnArchive) continue;
      let entry: Entry | null = null;
      try {
        entry = await matchWorkforestEntry(candidate.hostId, candidate.path);
      } catch {
        continue;
      }
      if (!entry || entry.state !== "ready") continue;
      enqueueCleanup({
        hostId: candidate.hostId,
        path: entry.path,
        kind: entryCleanupKind(entry),
        selector: entry.selector,
        source,
        dueAt,
      });
    }
  }

  async function collectProtectedPaths(
    hostId: string,
  ): Promise<ProtectedState> {
    const livePaths: string[] = [];
    const projectSources: string[] = [];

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
          livePaths.push(normalizePath(envPath));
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
          livePaths.push(normalizePath(env.path));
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
          projectSources.push(normalizePath(source.path));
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
            livePaths.push(normalizePath(term.cwd));
          }
        }
      } catch {
        // Best-effort only when terminals API is unavailable.
      }
    }

    return { livePaths, projectSources };
  }

  function isProjectSourcePinned(
    targetPath: string,
    state: ProtectedState,
  ): boolean {
    const normalized = normalizePath(targetPath);
    // Only project sources at or inside `targetPath` pin it; parent Workforest group-root
    // projects (e.g. `<workspaces>/<template>`) must not block deleting child checkouts.
    return state.projectSources.some((sourcePath) =>
      isWithin(sourcePath, normalized),
    );
  }

  function isReviewInUse(reviewPath: string, state: ProtectedState): boolean {
    const normalized = normalizePath(reviewPath);
    return (
      state.livePaths.some((livePath) => isWithin(livePath, normalized)) ||
      isProjectSourcePinned(normalized, state)
    );
  }

  function isEntryInUse(entry: Entry, state: ProtectedState): boolean {
    const normalized = normalizePath(entry.path);
    if (
      state.livePaths.some((livePath) => isWithin(livePath, normalized)) ||
      isProjectSourcePinned(normalized, state)
    ) {
      return true;
    }
    // Single-repository nested task lanes live beside their parent under `<repo>/_tasks/<change>`.
    if (entry.type === "worktree") {
      const tasksRoot = siblingTasksRoot(entry);
      return (
        state.livePaths.some((livePath) => isWithin(livePath, tasksRoot)) ||
        state.projectSources.some((sourcePath) =>
          isWithin(sourcePath, tasksRoot),
        )
      );
    }
    return false;
  }

  function entryProtectedReason(
    entry: Entry,
    state: ProtectedState,
  ): CleanupEntryStatus["protectedReason"] {
    if (isProtectedChangeName(entry.changeName)) return "default-branch";
    if (entry.state !== "ready") return "stale";
    if (isProjectSourcePinned(entry.path, state)) return "project-source";
    return null;
  }

  async function status(hostId: string): Promise<CleanupStatus> {
    const [settings, reviews, inv, protectedState] = await Promise.all([
      getSettings(),
      host.call("reviews", null, { hostId }),
      host.call("inventory", null, { hostId }),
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
    const queueByPath = new Map(
      queueRows.map((row) => [normalizePath(row.path), row]),
    );
    const allEntries = [...inv.repositories, ...inv.workspaces].sort(
      (a, b) => b.modifiedAtMs - a.modifiedAtMs,
    );
    return {
      hostId,
      settings,
      reviews: reviews.map((review) => ({
        ...review,
        inUse: isReviewInUse(review.path, protectedState),
        queuedDueAt:
          queueByPath.get(normalizePath(review.path))?.due_at ?? null,
      })),
      entries: allEntries.map((entry) => {
        const queued = queueByPath.get(normalizePath(entry.path));
        return {
          selector: entry.selector,
          kind: entryCleanupKind(entry),
          type: entry.type,
          groupName: entry.groupName,
          changeName: entry.changeName,
          path: entry.path,
          state: entry.state,
          modifiedAtMs: entry.modifiedAtMs,
          inUse: isEntryInUse(entry, protectedState),
          protectedReason: entryProtectedReason(entry, protectedState),
          queuedDueAt: queued?.due_at ?? null,
          lastBlocker: queued?.last_error ?? null,
        };
      }),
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
      const selectedKinds = new Set<CleanupKind>(
        runOptions.kinds && runOptions.kinds.length > 0
          ? runOptions.kinds
          : ALL_CLEANUP_KINDS,
      );
      const selectorFilter = runOptions.selector?.trim() || null;
      const needsReviews = selectedKinds.has("review");
      const needsInventory =
        selectedKinds.has("worktree") || selectedKinds.has("workspace");
      const settings = await getSettings();

      const result: CleanupRunResult = {
        hostId,
        dryRun,
        deleted: [],
        blocked: [],
        skippedInUse: [],
        skippedProtected: [],
        alreadyRemoved: [],
        errors: [],
      };

      const [reviews, inv, protectedState] = await Promise.all([
        needsReviews
          ? host.call("reviews", null, { hostId })
          : Promise.resolve<ReviewWorktree[]>([]),
        needsInventory
          ? host.call("inventory", null, { hostId })
          : Promise.resolve<Inventory>({ workspaces: [], repositories: [] }),
        collectProtectedPaths(hostId),
      ]);
      const reviewByPath = new Map(
        reviews.map((review) => [normalizePath(review.path), review]),
      );
      const allEntries = [...inv.repositories, ...inv.workspaces];
      const entryByPath = new Map(
        allEntries.map((entry) => [normalizePath(entry.path), entry]),
      );
      const handledPaths = new Set<string>();
      const currentTs = now();

      // 1. Process queued post-archive checkouts.
      const rawQueueRows = (
        forceDue
          ? db
              .prepare(
                `SELECT * FROM cleanup_queue WHERE host_id = ? ORDER BY due_at ASC`,
              )
              .all(hostId)
          : db
              .prepare(
                `SELECT * FROM cleanup_queue WHERE host_id = ? AND due_at <= ? ORDER BY due_at ASC`,
              )
              .all(hostId, currentTs)
      ) as QueueRow[];
      const queueRows = rawQueueRows.filter(
        (row) =>
          selectedKinds.has(row.kind) &&
          (!selectorFilter || row.selector === selectorFilter),
      );

      let mutated = false;
      for (const row of queueRows) {
        const path = normalizePath(row.path);
        handledPaths.add(path);

        if (row.kind === "review") {
          if (isReviewInUse(path, protectedState)) {
            result.skippedInUse.push({
              kind: "review",
              selector: row.selector,
              path,
            });
            if (!dryRun) {
              cancelQueuedPath(hostId, path);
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
            result.alreadyRemoved.push({
              kind: "review",
              selector: row.selector,
              path,
            });
            if (!dryRun) {
              clearPathTracking(hostId, path);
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
                kind: "review",
                selector: liveReview.selector,
                path,
              });
              if (!dryRun) {
                clearPathTracking(hostId, path);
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
                kind: "review",
                selector: liveReview.selector,
                path,
                source: row.source,
              });
              if (!dryRun) {
                mutated = true;
                clearPathTracking(hostId, path);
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
              kind: "review",
              selector: liveReview.selector,
              path,
              error: message,
            });
            if (!dryRun) {
              recordTransientFailure(
                hostId,
                path,
                "review",
                liveReview.selector,
                row.attempts,
                message,
                currentTs,
              );
            }
          }
          continue;
        }

        // Top-level worktree or workspace.
        const liveEntry = entryByPath.get(path);
        if (!liveEntry) {
          result.alreadyRemoved.push({
            kind: row.kind,
            selector: row.selector,
            path,
          });
          if (!dryRun) {
            clearPathTracking(hostId, path);
            recordHistory({
              hostId,
              path,
              kind: row.kind,
              selector: row.selector,
              outcome: "already-removed",
            });
          }
          continue;
        }

        const kind = entryCleanupKind(liveEntry);
        if (isProtectedChangeName(liveEntry.changeName)) {
          result.skippedProtected.push({
            kind,
            selector: liveEntry.selector,
            path,
            reason: "default-branch",
          });
          if (!dryRun) {
            cancelQueuedPath(hostId, path);
            recordHistory({
              hostId,
              path,
              kind,
              selector: liveEntry.selector,
              outcome: "skipped-protected",
              detail: "default-branch",
            });
          }
          continue;
        }

        if (isEntryInUse(liveEntry, protectedState)) {
          result.skippedInUse.push({
            kind,
            selector: liveEntry.selector,
            path,
          });
          if (!dryRun) {
            cancelQueuedPath(hostId, path);
            recordHistory({
              hostId,
              path,
              kind,
              selector: liveEntry.selector,
              outcome: "skipped-in-use",
            });
          }
          continue;
        }

        try {
          const outcome = await host.call(
            "deleteEntry",
            {
              selector: liveEntry.selector,
              path: liveEntry.path,
              ...(dryRun ? { dryRun: true } : {}),
            },
            { hostId, timeoutMs: DELETE_ENTRY_TIMEOUT_MS },
          );
          if (outcome.status === "already-removed") {
            result.alreadyRemoved.push({
              kind,
              selector: liveEntry.selector,
              path,
            });
            if (!dryRun) {
              clearPathTracking(hostId, path);
              recordHistory({
                hostId,
                path,
                kind,
                selector: liveEntry.selector,
                outcome: "already-removed",
              });
            }
          } else if (outcome.status === "protected") {
            result.skippedProtected.push({
              kind,
              selector: liveEntry.selector,
              path,
              reason: "default-branch",
            });
            if (!dryRun) {
              cancelQueuedPath(hostId, path);
              recordHistory({
                hostId,
                path,
                kind,
                selector: liveEntry.selector,
                outcome: "skipped-protected",
                detail: outcome.blockers.join("; ") || "default-branch",
              });
            }
          } else if (outcome.status === "blocked") {
            result.blocked.push({
              kind,
              selector: liveEntry.selector,
              path,
              blockers: outcome.blockers,
            });
            if (!dryRun) {
              const detail =
                outcome.blockers.join("; ") ||
                "Blocked by Workforest delete safety checks";
              const retryWindowMs = settings.retryUnmergedDays * 86_400_000;
              if (
                retryWindowMs <= 0 ||
                currentTs - row.created_at >= retryWindowMs
              ) {
                cancelQueuedPath(hostId, path);
                recordHistory({
                  hostId,
                  path,
                  kind,
                  selector: liveEntry.selector,
                  outcome: retryWindowMs <= 0 ? "blocked" : "expired-blocked",
                  detail,
                });
              } else {
                const retryMinutes =
                  BLOCKED_RETRY_MINUTES[
                    Math.min(row.attempts, BLOCKED_RETRY_MINUTES.length - 1)
                  ]!;
                db.prepare(
                  `UPDATE cleanup_queue
                   SET attempts = ?, last_error = ?, due_at = ?, updated_at = ?
                   WHERE host_id = ? AND path = ?`,
                ).run(
                  row.attempts + 1,
                  detail,
                  currentTs + retryMinutes * 60_000,
                  currentTs,
                  hostId,
                  path,
                );
              }
            }
          } else {
            result.deleted.push({
              kind,
              selector: liveEntry.selector,
              path,
              source: row.source,
            });
            if (!dryRun) {
              mutated = true;
              clearPathTracking(hostId, path);
              recordHistory({
                hostId,
                path,
                kind,
                selector: liveEntry.selector,
                outcome: "deleted",
                detail: row.source,
              });
            }
          }
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          result.errors.push({
            kind,
            selector: liveEntry.selector,
            path,
            error: message,
          });
          if (!dryRun) {
            recordTransientFailure(
              hostId,
              path,
              kind,
              liveEntry.selector,
              row.attempts,
              message,
              currentTs,
            );
          }
        }
      }

      // 2. Optional orphan sweep for unreferenced checkouts not already in the due queue.
      if (includeOrphans || allUnused) {
        if (needsReviews) {
          const minAgeMs = settings.reviewOrphanMinAgeDays * 86_400_000;
          for (const review of reviews) {
            if (selectorFilter && review.selector !== selectorFilter) continue;
            const path = normalizePath(review.path);
            if (handledPaths.has(path)) continue;
            if (isReviewInUse(path, protectedState)) {
              result.skippedInUse.push({
                kind: "review",
                selector: review.selector,
                path,
              });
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
                result.alreadyRemoved.push({
                  kind: "review",
                  selector: review.selector,
                  path,
                });
              } else {
                const source = allUnused ? "manual-sweep" : "orphan-sweep";
                result.deleted.push({
                  kind: "review",
                  selector: review.selector,
                  path,
                  source,
                });
                if (!dryRun) {
                  mutated = true;
                  clearPathTracking(hostId, path);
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
                kind: "review",
                selector: review.selector,
                path,
                error: message,
              });
            }
          }
        }

        if (needsInventory) {
          const minAgeMs = settings.workspaceOrphanMinAgeDays * 86_400_000;
          for (const entry of allEntries) {
            const kind = entryCleanupKind(entry);
            if (!selectedKinds.has(kind)) continue;
            if (selectorFilter && entry.selector !== selectorFilter) continue;
            const path = normalizePath(entry.path);
            if (handledPaths.has(path)) continue;

            if (isProtectedChangeName(entry.changeName)) {
              result.skippedProtected.push({
                kind,
                selector: entry.selector,
                path,
                reason: "default-branch",
              });
              continue;
            }
            if (entry.state !== "ready") {
              result.skippedProtected.push({
                kind,
                selector: entry.selector,
                path,
                reason: "stale",
              });
              continue;
            }
            if (isEntryInUse(entry, protectedState)) {
              result.skippedInUse.push({
                kind,
                selector: entry.selector,
                path,
              });
              continue;
            }
            if (!allUnused && currentTs - entry.modifiedAtMs < minAgeMs) {
              continue;
            }

            try {
              const outcome = await host.call(
                "deleteEntry",
                {
                  selector: entry.selector,
                  path: entry.path,
                  ...(dryRun ? { dryRun: true } : {}),
                },
                { hostId, timeoutMs: DELETE_ENTRY_TIMEOUT_MS },
              );
              if (outcome.status === "already-removed") {
                result.alreadyRemoved.push({
                  kind,
                  selector: entry.selector,
                  path,
                });
              } else if (outcome.status === "protected") {
                result.skippedProtected.push({
                  kind,
                  selector: entry.selector,
                  path,
                  reason: "default-branch",
                });
              } else if (outcome.status === "blocked") {
                result.blocked.push({
                  kind,
                  selector: entry.selector,
                  path,
                  blockers: outcome.blockers,
                });
              } else {
                const source = allUnused ? "manual-sweep" : "orphan-sweep";
                result.deleted.push({
                  kind,
                  selector: entry.selector,
                  path,
                  source,
                });
                if (!dryRun) {
                  mutated = true;
                  clearPathTracking(hostId, path);
                  recordHistory({
                    hostId,
                    path,
                    kind,
                    selector: entry.selector,
                    outcome: "deleted",
                    detail: source,
                  });
                }
              }
            } catch (error) {
              const message =
                error instanceof Error ? error.message : String(error);
              result.errors.push({
                kind,
                selector: entry.selector,
                path,
                error: message,
              });
            }
          }
        }
      }

      if (mutated) {
        invalidateHostCaches(hostId);
        bb.realtime.publish("changed", { hostId });
      }
      return result;
    });
  }

  function recordTransientFailure(
    hostId: string,
    path: string,
    kind: CleanupKind,
    selector: string,
    previousAttempts: number,
    message: string,
    currentTs: number,
  ) {
    const nextAttempts = previousAttempts + 1;
    if (nextAttempts >= MAX_ATTEMPTS) {
      cancelQueuedPath(hostId, path);
      recordHistory({
        hostId,
        path,
        kind,
        selector,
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

  async function sweepDueQueues(): Promise<void> {
    const settings = await getSettings();
    const enabledKinds: CleanupKind[] = [];
    if (settings.autoCleanupReviewsOnArchive) enabledKinds.push("review");
    if (settings.autoCleanupWorkspacesOnArchive) {
      enabledKinds.push("worktree", "workspace");
    }
    if (enabledKinds.length === 0) return;

    const placeholders = enabledKinds.map(() => "?").join(", ");
    const dueHosts = db
      .prepare(
        `SELECT DISTINCT host_id FROM cleanup_queue WHERE due_at <= ? AND kind IN (${placeholders})`,
      )
      .all(now(), ...enabledKinds) as { host_id: string }[];
    if (dueHosts.length === 0) return;

    const hosts = await bb.sdk.hosts.list();
    const connected = new Set(
      hosts.filter((h) => h.status === "connected").map((h) => h.id),
    );
    for (const row of dueHosts) {
      if (!connected.has(row.host_id)) continue;
      try {
        await runForHost(row.host_id, { kinds: enabledKinds });
      } catch (error) {
        bb.log.warn(
          `Workforest cleanup failed on ${row.host_id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async function sweepOrphans(): Promise<void> {
    const settings = await getSettings();
    const autoKinds: CleanupKind[] = [];
    if (settings.reviewOrphanSweepMode === "auto") autoKinds.push("review");
    if (settings.workspaceOrphanSweepMode === "auto") {
      autoKinds.push("worktree", "workspace");
    }
    if (autoKinds.length === 0) return;

    const hosts = await bb.sdk.hosts.list();
    for (const candidate of hosts) {
      if (candidate.status !== "connected") continue;
      if ((candidate as { type?: string }).type === "ephemeral") continue;
      try {
        await runForHost(candidate.id, {
          includeOrphans: true,
          kinds: autoKinds,
        });
      } catch (error) {
        bb.log.warn(
          `Workforest orphan sweep failed on ${candidate.id}: ${error instanceof Error ? error.message : String(error)}`,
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

  bb.background.schedule("cleanup-queue", "*/5 * * * *", () =>
    sweepDueQueues(),
  );
  bb.background.schedule("cleanup-orphan-sweep", "17 3 * * *", () =>
    sweepOrphans(),
  );

  return {
    status,
    runForHost,
    sweepDueQueues,
    sweepOrphans,
  };
}
