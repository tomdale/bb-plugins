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
  type ProtectedReason,
  type ReviewWorktree,
  hostContract,
} from "./contracts.js";
import {
  findOwningEntry,
  isProtectedChangeName,
  isWithin,
  taskLaneRoot,
} from "./workforest.js";

const ALL_CLEANUP_KINDS: readonly CleanupKind[] = [
  "review",
  "worktree",
  "workspace",
];
const DEFAULT_MANUAL_KINDS: readonly CleanupKind[] = ["review"];
const BACKOFF_MINUTES = [5, 15, 60, 360] as const;
const BLOCKED_RETRY_MINUTES = [60, 360] as const;
const MAX_TRANSIENT_ATTEMPTS = 10;
const MAX_HISTORY_ROWS = 200;
const DISCOVERY_CACHE_TTL_MS = 10_000;
const DELETE_REVIEW_TIMEOUT_MS = 6 * 60 * 1000;
// Exceeds the bounded sequential sum of host steps (inventory/config 24s +
// detail 60s + bounded git cleanliness checks 60s + preview 120s + non-forced
// wf delete 300s = 564s) with transport margin.
const DELETE_ENTRY_TIMEOUT_MS = 12 * 60 * 1000;
const THREAD_PAGE_SIZE = 500;
const ENV_PAGE_SIZE = 500;
const CANONICALIZE_BATCH_SIZE = 4000;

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
  blocked_attempts: number;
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
  canonical: Map<string, string>;
}

type UnifiedDeleteOutcome =
  | { status: "deleted" | "dry-run" | "already-removed" }
  | { status: "blocked"; blockers: string[] }
  | { status: "protected"; reason: ProtectedReason; blockers: string[] };

export interface CleanupOptions {
  now?: () => number;
  cachedInventory?: (hostId: string) => Promise<Inventory>;
  invalidateInventory?: (hostId: string) => void;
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

function isNotFoundError(error: unknown): boolean {
  const err = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
  } | null;
  if (typeof err?.status === "number") return err.status === 404;
  if (typeof err?.statusCode === "number") return err.statusCode === 404;
  return err?.code === "not_found" || err?.code === "environment_not_found";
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
    blockedAttempts: row.blocked_attempts ?? 0,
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

function isWithinResolved(
  candidate: string,
  root: string,
  canonical: ReadonlyMap<string, string>,
): boolean {
  const normCandidate = normalizePath(candidate);
  const normRoot = normalizePath(root);
  if (isWithin(normCandidate, normRoot)) return true;
  const canonCandidate = normalizePath(
    canonical.get(normCandidate) ?? normCandidate,
  );
  const canonRoot = normalizePath(canonical.get(normRoot) ?? normRoot);
  return isWithin(canonCandidate, canonRoot);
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
      blocked_attempts INTEGER NOT NULL DEFAULT 0,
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
  // Additive migration for databases created before `blocked_attempts` was tracked separately.
  // Conservatively migrate previously attempted non-review rows into blocked retry state so
  // expiration still applies and historical blocked attempts do not exhaust transient retries.
  const queueCols = db
    .prepare(`PRAGMA table_info(cleanup_queue)`)
    .all() as Array<{ name: string }>;
  if (!queueCols.some((col) => col.name === "blocked_attempts")) {
    db.exec(`
      ALTER TABLE cleanup_queue ADD COLUMN blocked_attempts INTEGER NOT NULL DEFAULT 0;
      UPDATE cleanup_queue
      SET blocked_attempts = attempts, attempts = 0
      WHERE kind != 'review' AND attempts > 0;
    `);
  }

  const reviewCache = new Map<
    string,
    { expires: number; promise: Promise<ReviewWorktree[]> }
  >();
  const localInventoryCache = new Map<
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
    localInventoryCache.delete(hostId);
    options.invalidateInventory?.(hostId);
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
    if (options.cachedInventory) return options.cachedInventory(hostId);
    const cached = localInventoryCache.get(hostId);
    if (cached && cached.expires > now()) return cached.promise;
    const promise = host.call("inventory", null, { hostId });
    localInventoryCache.set(hostId, {
      expires: now() + DISCOVERY_CACHE_TTL_MS,
      promise,
    });
    try {
      return await promise;
    } catch (error) {
      localInventoryCache.delete(hostId);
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
    const matched = findOwningEntry(
      [...inv.repositories, ...inv.workspaces],
      normalized,
    );
    if (!matched || isProtectedChangeName(matched.changeName)) return null;
    // Delegated child threads inside a workspace's `_tasks/` lane do not own the parent workspace.
    if (
      matched.type !== "worktree" &&
      isWithin(normalized, posix.join(normalizePath(matched.path), "_tasks"))
    ) {
      return null;
    }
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
    cancelQueuedPath(hostId, normalized);
    db.prepare(
      `DELETE FROM cleanup_tracked_paths WHERE host_id = ? AND path = ?`,
    ).run(hostId, normalized);
  }

  function rescheduleQueueRow(
    hostId: string,
    path: string,
    next: {
      attempts: number;
      blockedAttempts: number;
      error: string;
      dueAt: number;
      updatedAt: number;
    },
  ) {
    db.prepare(
      `UPDATE cleanup_queue
       SET attempts = ?, blocked_attempts = ?, last_error = ?, due_at = ?, updated_at = ?
       WHERE host_id = ? AND path = ?`,
    ).run(
      next.attempts,
      next.blockedAttempts,
      next.error,
      next.dueAt,
      next.updatedAt,
      hostId,
      normalizePath(path),
    );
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
    // Refresh `created_at` on re-archive so the `retryUnmergedDays` window starts
    // from the latest archive event rather than an older abandoned cycle.
    db.prepare(
      `INSERT INTO cleanup_queue (host_id, path, kind, selector, source, due_at, attempts, blocked_attempts, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)
       ON CONFLICT (host_id, path) DO UPDATE SET
         kind = excluded.kind,
         selector = excluded.selector,
         source = excluded.source,
         due_at = MAX(cleanup_queue.due_at, excluded.due_at),
         attempts = 0,
         blocked_attempts = 0,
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
    observeOptions: { cancelQueueIfLive: boolean },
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
          observeOptions.cancelQueueIfLive &&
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
        observeOptions.cancelQueueIfLive &&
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
    candidatePaths: readonly string[] = [],
  ): Promise<ProtectedState> {
    const livePaths: string[] = [];
    const projectSources: string[] = [];

    // 1. All unarchived, non-deleted BB threads across hosts so cross-host
    // linked work environments on `hostId` are never missed (fail closed on SDK error).
    const extraEnvIds = new Set<string>();
    let offset = 0;
    while (true) {
      const page = await bb.sdk.threads.list({
        archived: false,
        includeHidden: true,
        limit: THREAD_PAGE_SIZE,
        offset,
      });
      for (const thread of page) {
        if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
        const primaryHostId = (thread as { environmentHostId?: string | null })
          .environmentHostId;
        const envPath = (thread as { environmentPath?: string | null })
          .environmentPath;
        if (
          primaryHostId === hostId &&
          typeof envPath === "string" &&
          envPath.trim()
        ) {
          livePaths.push(normalizePath(envPath));
        } else if (
          (!primaryHostId || primaryHostId === hostId) &&
          !envPath &&
          thread.environmentId
        ) {
          extraEnvIds.add(thread.environmentId);
        }
        // Feature-detect `workEnvironmentIds` returned by BB servers that support
        // linked work environments (pinned SDK 0.6.9 types predate this field).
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
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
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

    // 3. Open BB terminals on this host (typed `{ sessions }` SDK contract; fail closed on error).
    const envTerminalCandidates: Array<{ id: string; path: string }> = [];
    if (typeof bb.sdk.terminals?.list === "function") {
      const hostTerminals = await bb.sdk.terminals.list({
        scope: { kind: "host_path", hostId },
      });
      for (const session of hostTerminals.sessions) {
        if (session.status === "exited") continue;
        if (
          typeof session.initialCwd === "string" &&
          session.initialCwd.trim()
        ) {
          livePaths.push(normalizePath(session.initialCwd));
        }
      }

      // `host_path` scope excludes threadless environment-scoped sessions; check those too.
      if (
        candidatePaths.length > 0 &&
        typeof bb.sdk.environments?.list === "function"
      ) {
        let envOffset = 0;
        while (true) {
          const envPage = await bb.sdk.environments.list({
            hostId,
            limit: ENV_PAGE_SIZE,
            offset: envOffset,
          });
          for (const env of envPage) {
            if (
              env.hostId === hostId &&
              env.status !== "destroyed" &&
              typeof env.path === "string" &&
              env.path.trim()
            ) {
              envTerminalCandidates.push({
                id: env.id,
                path: normalizePath(env.path),
              });
            }
          }
          if (envPage.length < ENV_PAGE_SIZE) break;
          envOffset += envPage.length;
        }
      }
    }

    async function canonicalizeInto(
      paths: Iterable<string>,
      target: Map<string, string>,
    ): Promise<void> {
      const unique = [...new Set(paths)];
      for (let i = 0; i < unique.length; i += CANONICALIZE_BATCH_SIZE) {
        const chunk = unique.slice(i, i + CANONICALIZE_BATCH_SIZE);
        const resolved = await host.call(
          "canonicalizePaths",
          { paths: chunk },
          { hostId },
        );
        for (const [key, value] of Object.entries(resolved)) {
          target.set(normalizePath(key), normalizePath(value));
        }
      }
    }

    // 4. Canonicalize candidate and protected paths on the host so symlinked aliases match.
    const pathsToCanonicalize = new Set<string>();
    for (const p of candidatePaths) pathsToCanonicalize.add(normalizePath(p));
    for (const p of livePaths) pathsToCanonicalize.add(p);
    for (const p of projectSources) pathsToCanonicalize.add(p);
    for (const env of envTerminalCandidates) pathsToCanonicalize.add(env.path);

    const canonical = new Map<string, string>();
    await canonicalizeInto(pathsToCanonicalize, canonical);

    // Query environment-scoped terminals only for environments overlapping candidate paths.
    if (
      envTerminalCandidates.length > 0 &&
      typeof bb.sdk.terminals?.list === "function"
    ) {
      const normalizedCandidates = candidatePaths.map(normalizePath);
      const relevantEnvs = envTerminalCandidates.filter((env) =>
        normalizedCandidates.some((candidate) =>
          isWithinResolved(env.path, candidate, canonical),
        ),
      );
      const newlyDiscoveredPaths = new Set<string>();
      for (const env of relevantEnvs) {
        const envTerminals = await bb.sdk.terminals.list({
          scope: { kind: "environment", environmentId: env.id },
        });
        for (const session of envTerminals.sessions) {
          if (session.status === "exited") continue;
          livePaths.push(env.path);
          if (
            typeof session.initialCwd === "string" &&
            session.initialCwd.trim()
          ) {
            const cwd = normalizePath(session.initialCwd);
            livePaths.push(cwd);
            if (!canonical.has(cwd)) newlyDiscoveredPaths.add(cwd);
          }
        }
      }
      await canonicalizeInto(newlyDiscoveredPaths, canonical);
    }

    return { livePaths, projectSources, canonical };
  }

  function isProjectSourcePinned(
    targetPath: string,
    state: ProtectedState,
  ): boolean {
    const normalized = normalizePath(targetPath);
    // Only project sources at or inside `targetPath` pin it; parent Workforest group-root
    // projects (e.g. `<workspaces>/<template>`) must not block deleting child checkouts.
    return state.projectSources.some((sourcePath) =>
      isWithinResolved(sourcePath, normalized, state.canonical),
    );
  }

  function isReviewInUse(reviewPath: string, state: ProtectedState): boolean {
    const normalized = normalizePath(reviewPath);
    return (
      state.livePaths.some((livePath) =>
        isWithinResolved(livePath, normalized, state.canonical),
      ) || isProjectSourcePinned(normalized, state)
    );
  }

  function isEntryInUse(entry: Entry, state: ProtectedState): boolean {
    const normalized = normalizePath(entry.path);
    if (
      state.livePaths.some((livePath) =>
        isWithinResolved(livePath, normalized, state.canonical),
      ) ||
      isProjectSourcePinned(normalized, state)
    ) {
      return true;
    }
    // Single-repository nested task lanes live beside their parent under `<repo>/_tasks/<change>`.
    if (entry.type === "worktree") {
      const tasksRoot = taskLaneRoot(entry);
      return (
        state.livePaths.some((livePath) =>
          isWithinResolved(livePath, tasksRoot, state.canonical),
        ) ||
        state.projectSources.some((sourcePath) =>
          isWithinResolved(sourcePath, tasksRoot, state.canonical),
        )
      );
    }
    return false;
  }

  function assessEntry(
    entry: Entry,
    state: ProtectedState,
  ): {
    hardProtectedReason: "default-branch" | "stale" | null;
    statusProtectedReason: ProtectedReason | null;
    inUse: boolean;
  } {
    const inUse = isEntryInUse(entry, state);
    if (isProtectedChangeName(entry.changeName)) {
      return {
        hardProtectedReason: "default-branch",
        statusProtectedReason: "default-branch",
        inUse,
      };
    }
    if (entry.state !== "ready") {
      return {
        hardProtectedReason: "stale",
        statusProtectedReason: "stale",
        inUse,
      };
    }
    return {
      hardProtectedReason: null,
      statusProtectedReason: isProjectSourcePinned(entry.path, state)
        ? "project-source"
        : null,
      inUse,
    };
  }

  function candidatePathsFor(
    reviews: readonly ReviewWorktree[],
    entries: readonly Entry[],
    extraPaths: readonly string[] = [],
  ): string[] {
    const paths: string[] = [];
    for (const review of reviews) paths.push(normalizePath(review.path));
    for (const entry of entries) {
      paths.push(normalizePath(entry.path));
      if (entry.type === "worktree") paths.push(taskLaneRoot(entry));
    }
    for (const extra of extraPaths) paths.push(normalizePath(extra));
    return paths;
  }

  async function executeHostDelete(
    hostId: string,
    target: { kind: CleanupKind; selector: string; path: string },
    dryRun: boolean,
  ): Promise<UnifiedDeleteOutcome> {
    if (target.kind === "review") {
      const outcome = await host.call(
        "deleteReview",
        { path: target.path, ...(dryRun ? { dryRun: true } : {}) },
        { hostId, timeoutMs: DELETE_REVIEW_TIMEOUT_MS },
      );
      return { status: outcome.status };
    }
    const outcome = await host.call(
      "deleteEntry",
      {
        selector: target.selector,
        path: target.path,
        ...(dryRun ? { dryRun: true } : {}),
      },
      { hostId, timeoutMs: DELETE_ENTRY_TIMEOUT_MS },
    );
    if (outcome.status === "blocked") {
      return { status: "blocked", blockers: outcome.blockers };
    }
    if (outcome.status === "protected") {
      return {
        status: "protected",
        reason: outcome.protectedReason ?? "default-branch",
        blockers: outcome.blockers,
      };
    }
    return { status: outcome.status };
  }

  async function status(hostId: string): Promise<CleanupStatus> {
    const [settings, reviews, inv] = await Promise.all([
      getSettings(),
      host.call("reviews", null, { hostId }),
      host.call("inventory", null, { hostId }),
    ]);
    const allEntries = [...inv.repositories, ...inv.workspaces].sort(
      (a, b) => b.modifiedAtMs - a.modifiedAtMs,
    );
    const protectedState = await collectProtectedPaths(
      hostId,
      candidatePathsFor(reviews, allEntries),
    );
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
        const assessment = assessEntry(entry, protectedState);
        return {
          selector: entry.selector,
          kind: entryCleanupKind(entry),
          type: entry.type,
          groupName: entry.groupName,
          changeName: entry.changeName,
          path: entry.path,
          state: entry.state,
          modifiedAtMs: entry.modifiedAtMs,
          inUse: assessment.inUse,
          protectedReason: assessment.statusProtectedReason,
          queuedDueAt: queued?.due_at ?? null,
          lastBlocker: queued?.last_error ?? null,
        } satisfies CleanupEntryStatus;
      }),
      queue: queueRows.map(mapQueueRow),
      history: historyRows.map(mapHistoryRow),
    };
  }

  async function runForHost(
    hostId: string,
    runOptions: CleanupRunOptions = {},
  ): Promise<CleanupRunResult> {
    if (runOptions.selector !== undefined && !runOptions.selector.trim()) {
      throw new Error("Cleanup selector must be a non-empty string.");
    }
    return withHostLock(hostId, async () => {
      const dryRun = runOptions.dryRun === true;
      const includeOrphans = runOptions.includeOrphans === true;
      const allUnused = runOptions.allUnused === true;
      const forceDue = runOptions.forceDue === true;
      const selectorFilter = runOptions.selector?.trim() ?? null;
      // Preserve review-only scope for legacy unqualified cleanup calls unless
      // explicit `kinds` or a targeted `selector` are supplied.
      const effectiveKinds =
        runOptions.kinds && runOptions.kinds.length > 0
          ? runOptions.kinds
          : selectorFilter
            ? ALL_CLEANUP_KINDS
            : DEFAULT_MANUAL_KINDS;
      const selectedKinds = new Set<CleanupKind>(effectiveKinds);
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

      const [reviews, inv] = await Promise.all([
        needsReviews
          ? host.call("reviews", null, { hostId })
          : Promise.resolve<ReviewWorktree[]>([]),
        needsInventory
          ? host.call("inventory", null, { hostId })
          : Promise.resolve<Inventory>({ workspaces: [], repositories: [] }),
      ]);
      const reviewByPath = new Map(
        reviews.map((review) => [normalizePath(review.path), review]),
      );
      const allEntries = [...inv.repositories, ...inv.workspaces];
      const entryByPath = new Map(
        allEntries.map((entry) => [normalizePath(entry.path), entry]),
      );
      const currentTs = now();

      // Track ALL queued paths so orphan sweeps never preempt an active archive
      // grace window or blocked-retry backoff.
      const allQueuedRows = db
        .prepare(
          `SELECT * FROM cleanup_queue WHERE host_id = ? ORDER BY due_at ASC`,
        )
        .all(hostId) as QueueRow[];
      const allQueuedPaths = new Set(
        allQueuedRows.map((row) => normalizePath(row.path)),
      );
      const queueRows = allQueuedRows.filter(
        (row) =>
          (forceDue || row.due_at <= currentTs) &&
          selectedKinds.has(row.kind) &&
          (!selectorFilter || row.selector === selectorFilter),
      );

      const allCandidatePaths = candidatePathsFor(
        reviews,
        allEntries,
        queueRows.map((row) => row.path),
      );
      let protectedState = await collectProtectedPaths(
        hostId,
        allCandidatePaths,
      );
      let mutated = false;
      let needsFreshProtection = false;

      async function ensureFreshProtection() {
        if (dryRun || !needsFreshProtection) return;
        protectedState = await collectProtectedPaths(hostId, allCandidatePaths);
        needsFreshProtection = false;
      }

      function applyOutcome(
        target: { kind: CleanupKind; selector: string; path: string },
        outcome: UnifiedDeleteOutcome,
        context:
          { mode: "queue"; row: QueueRow } | { mode: "sweep"; source: string },
      ) {
        if (outcome.status === "already-removed") {
          result.alreadyRemoved.push(target);
          if (!dryRun) {
            clearPathTracking(hostId, target.path);
            if (context.mode === "queue") {
              recordHistory({ ...target, hostId, outcome: "already-removed" });
            }
          }
          return;
        }
        if (outcome.status === "protected") {
          result.skippedProtected.push({ ...target, reason: outcome.reason });
          if (!dryRun && context.mode === "queue") {
            cancelQueuedPath(hostId, target.path);
            recordHistory({
              ...target,
              hostId,
              outcome: "skipped-protected",
              detail: outcome.blockers.join("; ") || outcome.reason,
            });
          }
          return;
        }
        if (outcome.status === "blocked") {
          result.blocked.push({ ...target, blockers: outcome.blockers });
          if (!dryRun && context.mode === "queue") {
            const detail =
              outcome.blockers.join("; ") ||
              "Blocked by Workforest delete safety checks";
            const retryWindowMs = settings.retryUnmergedDays * 86_400_000;
            const evalTs = now();
            if (
              retryWindowMs <= 0 ||
              evalTs - context.row.created_at >= retryWindowMs
            ) {
              cancelQueuedPath(hostId, target.path);
              recordHistory({
                ...target,
                hostId,
                outcome: retryWindowMs <= 0 ? "blocked" : "expired-blocked",
                detail,
              });
            } else {
              const nextBlocked = (context.row.blocked_attempts ?? 0) + 1;
              const retryMinutes =
                BLOCKED_RETRY_MINUTES[
                  Math.min(nextBlocked - 1, BLOCKED_RETRY_MINUTES.length - 1)
                ]!;
              // Reset transient error attempts on a clean blocker response so
              // normal blocked retries do not consume the transient error budget.
              rescheduleQueueRow(hostId, target.path, {
                attempts: 0,
                blockedAttempts: nextBlocked,
                error: detail,
                dueAt: evalTs + retryMinutes * 60_000,
                updatedAt: evalTs,
              });
            }
          }
          return;
        }

        const source =
          context.mode === "queue" ? context.row.source : context.source;
        result.deleted.push({ ...target, source });
        if (!dryRun) {
          mutated = true;
          clearPathTracking(hostId, target.path);
          recordHistory({
            ...target,
            hostId,
            outcome: "deleted",
            detail: source,
          });
        }
      }

      function handleTransientError(
        target: { kind: CleanupKind; selector: string; path: string },
        error: unknown,
        queueRow?: QueueRow,
      ) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push({ ...target, error: message });
        if (!dryRun && queueRow) {
          const evalTs = now();
          const nextAttempts = queueRow.attempts + 1;
          if (nextAttempts >= MAX_TRANSIENT_ATTEMPTS) {
            cancelQueuedPath(hostId, target.path);
            recordHistory({
              ...target,
              hostId,
              outcome: "failed",
              detail: message,
            });
          } else {
            const backoffMinutes =
              BACKOFF_MINUTES[
                Math.min(nextAttempts - 1, BACKOFF_MINUTES.length - 1)
              ]!;
            rescheduleQueueRow(hostId, target.path, {
              attempts: nextAttempts,
              blockedAttempts: queueRow.blocked_attempts ?? 0,
              error: message,
              dueAt: evalTs + backoffMinutes * 60_000,
              updatedAt: evalTs,
            });
          }
        }
      }

      // 1. Process queued post-archive checkouts.
      for (const row of queueRows) {
        const path = normalizePath(row.path);

        const liveReview =
          row.kind === "review" ? reviewByPath.get(path) : undefined;
        const liveEntry =
          row.kind !== "review" ? entryByPath.get(path) : undefined;
        const target = {
          kind: liveEntry ? entryCleanupKind(liveEntry) : row.kind,
          selector: liveEntry?.selector ?? liveReview?.selector ?? row.selector,
          path,
        };

        await ensureFreshProtection();

        // Re-verify the queue row AFTER protection refresh so cancellations or
        // reschedules arriving during earlier deletes or refresh are never missed.
        let activeRow = row;
        if (!dryRun) {
          const freshRow = db
            .prepare(
              `SELECT * FROM cleanup_queue WHERE host_id = ? AND path = ?`,
            )
            .get(hostId, path) as QueueRow | undefined;
          if (
            !freshRow ||
            freshRow.updated_at !== row.updated_at ||
            (!forceDue && freshRow.due_at > now())
          ) {
            continue;
          }
          activeRow = freshRow;
        }

        // Enforce retry window BEFORE issuing another delete on a previously blocked item.
        if (target.kind !== "review" && (activeRow.blocked_attempts ?? 0) > 0) {
          const retryWindowMs = settings.retryUnmergedDays * 86_400_000;
          if (now() - activeRow.created_at >= retryWindowMs) {
            const detail =
              activeRow.last_error ??
              "Retry window expired while checkout was blocked";
            result.blocked.push({ ...target, blockers: [detail] });
            if (!dryRun) {
              cancelQueuedPath(hostId, path);
              recordHistory({
                ...target,
                hostId,
                outcome: "expired-blocked",
                detail,
              });
            }
            continue;
          }
        }

        // If the item was omitted from discovery, probe the host NON-DESTRUCTIVELY
        // so we only clear tracking on confirmed ENOENT and never delete an entry
        // without evaluating its full protection state (including sibling `_tasks`).
        const missingFromDiscovery =
          target.kind === "review" ? !liveReview : !liveEntry;
        if (missingFromDiscovery) {
          if (isReviewInUse(path, protectedState)) {
            result.skippedInUse.push(target);
            if (!dryRun) {
              cancelQueuedPath(hostId, path);
              recordHistory({ ...target, hostId, outcome: "skipped-in-use" });
            }
            continue;
          }
          try {
            if (!dryRun) needsFreshProtection = true;
            const probe = await executeHostDelete(hostId, target, true);
            if (probe.status === "already-removed") {
              applyOutcome(target, probe, { mode: "queue", row: activeRow });
            } else {
              handleTransientError(
                target,
                new Error(
                  "Checkout was omitted from inventory; deferring deletion until the next pass.",
                ),
                activeRow,
              );
            }
          } catch (error) {
            handleTransientError(target, error, activeRow);
          }
          continue;
        }

        if (target.kind === "review") {
          if (isReviewInUse(path, protectedState)) {
            result.skippedInUse.push(target);
            if (!dryRun) {
              cancelQueuedPath(hostId, path);
              recordHistory({ ...target, hostId, outcome: "skipped-in-use" });
            }
            continue;
          }
        } else if (liveEntry) {
          const assessment = assessEntry(liveEntry, protectedState);
          if (assessment.hardProtectedReason) {
            applyOutcome(
              target,
              {
                status: "protected",
                reason: assessment.hardProtectedReason,
                blockers: [],
              },
              { mode: "queue", row: activeRow },
            );
            continue;
          }
          if (assessment.inUse) {
            result.skippedInUse.push(target);
            if (!dryRun) {
              cancelQueuedPath(hostId, path);
              recordHistory({ ...target, hostId, outcome: "skipped-in-use" });
            }
            continue;
          }
        }

        try {
          if (!dryRun) needsFreshProtection = true;
          const outcome = await executeHostDelete(
            hostId,
            {
              kind: target.kind,
              selector: target.selector,
              path: liveEntry?.path ?? liveReview?.path ?? path,
            },
            dryRun,
          );
          applyOutcome(target, outcome, { mode: "queue", row: activeRow });
        } catch (error) {
          handleTransientError(target, error, activeRow);
        }
      }

      function isCurrentlyQueued(path: string): boolean {
        return (
          db
            .prepare(
              `SELECT 1 FROM cleanup_queue WHERE host_id = ? AND path = ?`,
            )
            .get(hostId, path) !== undefined
        );
      }

      // 2. Optional orphan sweep for unreferenced checkouts not already queued.
      if (includeOrphans || allUnused) {
        const sweepSource = allUnused ? "manual-sweep" : "orphan-sweep";

        if (needsReviews) {
          const minAgeMs = settings.reviewOrphanMinAgeDays * 86_400_000;
          for (const review of reviews) {
            if (selectorFilter && review.selector !== selectorFilter) continue;
            const path = normalizePath(review.path);
            if (allQueuedPaths.has(path)) continue;
            if (!allUnused && currentTs - review.createdAtMs < minAgeMs) {
              continue;
            }
            await ensureFreshProtection();
            if (isCurrentlyQueued(path)) continue;
            const target = {
              kind: "review" as const,
              selector: review.selector,
              path,
            };
            if (isReviewInUse(path, protectedState)) {
              result.skippedInUse.push(target);
              continue;
            }
            try {
              if (!dryRun) needsFreshProtection = true;
              const outcome = await executeHostDelete(
                hostId,
                { ...target, path: review.path },
                dryRun,
              );
              applyOutcome(target, outcome, {
                mode: "sweep",
                source: sweepSource,
              });
            } catch (error) {
              handleTransientError(target, error);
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
            if (allQueuedPaths.has(path)) continue;

            await ensureFreshProtection();
            if (isCurrentlyQueued(path)) continue;
            const target = { kind, selector: entry.selector, path };
            const assessment = assessEntry(entry, protectedState);
            if (assessment.hardProtectedReason) {
              result.skippedProtected.push({
                ...target,
                reason: assessment.hardProtectedReason,
              });
              continue;
            }
            if (assessment.inUse) {
              result.skippedInUse.push(target);
              continue;
            }
            if (!allUnused && currentTs - entry.modifiedAtMs < minAgeMs) {
              continue;
            }

            try {
              if (!dryRun) needsFreshProtection = true;
              const outcome = await executeHostDelete(
                hostId,
                { ...target, path: entry.path },
                dryRun,
              );
              applyOutcome(target, outcome, {
                mode: "sweep",
                source: sweepSource,
              });
            } catch (error) {
              handleTransientError(target, error);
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
