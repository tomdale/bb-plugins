import type {
  CleanupHistoryItem,
  CleanupKind,
  CleanupQueueItem,
  CleanupRunResult,
  CleanupStatus,
} from "../contracts.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

export const ALL_CLEANUP_KINDS: CleanupKind[] = [
  "review",
  "worktree",
  "workspace",
];

export type CleanupTab = "blocked" | "queued" | "orphans" | "history";
export type CleanupKindFilter = "all" | CleanupKind;

export interface BlockedCleanupItem {
  item: CleanupQueueItem;
  reason: string;
  isTransientError: boolean;
  isDue: boolean;
  retryExpiresAt: number | null;
  canInspect: boolean;
}

export interface QueuedCleanupItem {
  item: CleanupQueueItem;
  isDue: boolean;
  canInspect: boolean;
}

export interface OrphanCleanupItem {
  kind: CleanupKind;
  selector: string;
  path: string;
  timestampMs: number;
  subtitle: string | null;
  canInspect: boolean;
}

export interface CleanupView {
  blocked: BlockedCleanupItem[];
  queued: QueuedCleanupItem[];
  dueQueuedCount: number;
  orphans: OrphanCleanupItem[];
  history: CleanupHistoryItem[];
  defaultTab: CleanupTab;
  hasUrgentItems: boolean;
}

export interface RowPreviewOutcome {
  tone: "safe" | "blocked" | "neutral" | "error";
  text: string;
}

export function isBlockedQueueItem(row: CleanupQueueItem): boolean {
  return (
    row.blockedAttempts > 0 || (row.attempts > 0 && Boolean(row.lastError))
  );
}

export function deriveCleanupView(
  status: CleanupStatus,
  now = Date.now(),
): CleanupView {
  const blocked: BlockedCleanupItem[] = [];
  const queued: QueuedCleanupItem[] = [];

  const sortedQueue = [...status.queue].sort(
    (a, b) => a.dueAt - b.dueAt || a.selector.localeCompare(b.selector),
  );

  for (const row of sortedQueue) {
    const canInspect = row.kind !== "review";
    if (isBlockedQueueItem(row)) {
      const retryExpiresAt =
        row.kind !== "review" && status.settings.retryUnmergedDays > 0
          ? row.createdAt + status.settings.retryUnmergedDays * DAY_MS
          : null;
      blocked.push({
        item: row,
        reason:
          row.lastError?.trim() || "Blocked by Workforest delete safety checks",
        isTransientError: row.blockedAttempts === 0 && row.attempts > 0,
        isDue: row.dueAt <= now,
        retryExpiresAt,
        canInspect,
      });
    } else {
      queued.push({
        item: row,
        isDue: row.dueAt <= now,
        canInspect,
      });
    }
  }

  const reviewMinAgeMs = status.settings.reviewOrphanMinAgeDays * DAY_MS;
  const workspaceMinAgeMs = status.settings.workspaceOrphanMinAgeDays * DAY_MS;

  const orphans: OrphanCleanupItem[] = [];
  for (const review of status.reviews) {
    if (review.inUse || review.queuedDueAt !== null) continue;
    if (now - review.createdAtMs < reviewMinAgeMs) continue;
    orphans.push({
      kind: "review",
      selector: review.selector,
      path: review.path,
      timestampMs: review.createdAtMs,
      subtitle: review.branch,
      canInspect: false,
    });
  }
  for (const entry of status.entries) {
    if (
      entry.inUse ||
      entry.protectedReason !== null ||
      entry.queuedDueAt !== null
    ) {
      continue;
    }
    if (now - entry.modifiedAtMs < workspaceMinAgeMs) continue;
    orphans.push({
      kind: entry.kind,
      selector: entry.selector,
      path: entry.path,
      timestampMs: entry.modifiedAtMs,
      subtitle: null,
      canInspect: true,
    });
  }
  orphans.sort(
    (a, b) =>
      a.timestampMs - b.timestampMs || a.selector.localeCompare(b.selector),
  );

  const defaultTab: CleanupTab =
    blocked.length > 0
      ? "blocked"
      : queued.length > 0
        ? "queued"
        : orphans.length > 0
          ? "orphans"
          : "history";

  return {
    blocked,
    queued,
    dueQueuedCount: queued.filter((entry) => entry.isDue).length,
    orphans,
    history: status.history,
    defaultTab,
    hasUrgentItems: blocked.length > 0 || queued.length > 0,
  };
}

export function filterOrphans(
  orphans: readonly OrphanCleanupItem[],
  kindFilter: CleanupKindFilter,
  query: string,
): OrphanCleanupItem[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return orphans.filter((item) => {
    if (kindFilter !== "all" && item.kind !== kindFilter) return false;
    if (terms.length === 0) return true;
    const haystack = [item.selector, item.path, item.subtitle ?? ""]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export function kindsForFilter(kindFilter: CleanupKindFilter): CleanupKind[] {
  return kindFilter === "all" ? [...ALL_CLEANUP_KINDS] : [kindFilter];
}

export function cleanupKindLabel(kind: CleanupKind): string {
  if (kind === "review") return "PR review";
  if (kind === "workspace") return "Workspace";
  return "Worktree";
}

export function kindFilterLabel(filter: CleanupKindFilter): string {
  if (filter === "all") return "All kinds";
  if (filter === "review") return "PR reviews";
  if (filter === "workspace") return "Workspaces";
  return "Worktrees";
}

export function cleanupSourceLabel(source: string): string {
  if (source === "thread.archived") return "After thread archive";
  if (source === "thread.deleted") return "After thread delete";
  if (source === "orphan-sweep") return "Orphan sweep";
  if (source === "manual-sweep") return "Manual cleanup";
  return source;
}

export function cleanupOutcomeLabel(outcome: string): string {
  switch (outcome) {
    case "deleted":
      return "Deleted";
    case "already-removed":
      return "Already removed";
    case "skipped-in-use":
      return "In use";
    case "skipped-protected":
      return "Protected";
    case "blocked":
      return "Blocked";
    case "expired-blocked":
      return "Retry expired";
    case "failed":
      return "Failed";
    default:
      return outcome;
  }
}

export function isFailureOutcome(outcome: string): boolean {
  return (
    outcome === "blocked" ||
    outcome === "expired-blocked" ||
    outcome === "failed"
  );
}

export function formatRelativeFuture(
  timestampMs: number,
  now = Date.now(),
): string {
  const diff = timestampMs - now;
  if (diff <= 0) return "Due now";
  if (diff < MINUTE_MS) return "In <1m";
  if (diff < HOUR_MS) return `In ${Math.ceil(diff / MINUTE_MS)}m`;
  if (diff < DAY_MS) return `In ${Math.round(diff / HOUR_MS)}h`;
  return `In ${Math.round(diff / DAY_MS)}d`;
}

export function formatAge(timestampMs: number, now = Date.now()): string {
  const days = Math.floor(Math.max(0, now - timestampMs) / DAY_MS);
  if (days === 0) return "Today";
  if (days === 1) return "1d old";
  if (days < 30) return `${days}d old`;
  if (days < 365) return `${Math.floor(days / 30)}mo old`;
  return `${Math.floor(days / 365)}y old`;
}

export function formatRelativePast(
  timestampMs: number,
  now = Date.now(),
): string {
  const diff = Math.max(0, now - timestampMs);
  if (diff < MINUTE_MS) return "Just now";
  if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)}m ago`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)}h ago`;
  if (diff < 30 * DAY_MS) return `${Math.floor(diff / DAY_MS)}d ago`;
  return `${Math.floor(diff / (30 * DAY_MS))}mo ago`;
}

export function cleanupSummaryText(view: CleanupView): string {
  const parts: string[] = [];
  if (view.blocked.length > 0) parts.push(`${view.blocked.length} blocked`);
  if (view.queued.length > 0) parts.push(`${view.queued.length} queued`);
  if (view.orphans.length > 0) {
    parts.push(
      `${view.orphans.length} ${view.orphans.length === 1 ? "orphan" : "orphans"}`,
    );
  }
  return parts.length > 0 ? parts.join(", ") : "Nothing to clean up";
}

export function mergeCleanupRunResults(
  hostId: string,
  dryRun: boolean,
  results: readonly CleanupRunResult[],
): CleanupRunResult {
  const merged: CleanupRunResult = {
    hostId,
    dryRun,
    deleted: [],
    blocked: [],
    skippedInUse: [],
    skippedProtected: [],
    alreadyRemoved: [],
    errors: [],
  };
  for (const result of results) {
    merged.deleted.push(...result.deleted);
    merged.blocked.push(...result.blocked);
    merged.skippedInUse.push(...result.skippedInUse);
    merged.skippedProtected.push(...result.skippedProtected);
    merged.alreadyRemoved.push(...result.alreadyRemoved);
    merged.errors.push(...result.errors);
  }
  return merged;
}

export function summarizeRunResult(result: CleanupRunResult): string {
  const parts: string[] = [];
  if (result.deleted.length > 0) {
    parts.push(
      result.dryRun
        ? `${result.deleted.length} ready to delete`
        : `${result.deleted.length} deleted`,
    );
  }
  if (result.blocked.length > 0) {
    parts.push(`${result.blocked.length} blocked`);
  }
  if (result.skippedInUse.length > 0) {
    parts.push(`${result.skippedInUse.length} in use`);
  }
  if (result.skippedProtected.length > 0) {
    parts.push(`${result.skippedProtected.length} protected`);
  }
  if (result.alreadyRemoved.length > 0) {
    parts.push(`${result.alreadyRemoved.length} already removed`);
  }
  if (result.errors.length > 0) {
    parts.push(
      `${result.errors.length} ${result.errors.length === 1 ? "error" : "errors"}`,
    );
  }
  return parts.length > 0 ? parts.join(", ") : "No matching checkouts changed";
}

export function rowPreviewFromResult(
  result: CleanupRunResult,
  selector: string,
): RowPreviewOutcome {
  const error = result.errors.find((item) => item.selector === selector);
  if (error) return { tone: "error", text: error.error };
  const blocked = result.blocked.find((item) => item.selector === selector);
  if (blocked) {
    return {
      tone: "blocked",
      text:
        blocked.blockers.join("; ") ||
        "Blocked by Workforest delete safety checks",
    };
  }
  const inUse = result.skippedInUse.find((item) => item.selector === selector);
  if (inUse) {
    return {
      tone: "neutral",
      text: "Skipped because an active thread, terminal, or project uses it",
    };
  }
  const protectedItem = result.skippedProtected.find(
    (item) => item.selector === selector,
  );
  if (protectedItem) {
    return {
      tone: "neutral",
      text: `Protected (${protectedItem.reason.replace("-", " ")})`,
    };
  }
  const alreadyRemoved = result.alreadyRemoved.find(
    (item) => item.selector === selector,
  );
  if (alreadyRemoved) {
    return { tone: "neutral", text: "Already removed from disk" };
  }
  const deletable = result.deleted.find((item) => item.selector === selector);
  if (deletable) {
    return { tone: "safe", text: "Safe to delete" };
  }
  return { tone: "neutral", text: "No cleanup action needed" };
}
