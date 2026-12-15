import { useRpc } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { Button } from "../components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { Icon } from "../components/ui/icon.js";
import { Input } from "../components/ui/input.js";
import type {
  CleanupKind,
  CleanupRunResult,
  rpcContract,
} from "../contracts.js";
import { useResource } from "../hooks/use-resource.js";
import {
  cleanupKindLabel,
  cleanupOutcomeLabel,
  cleanupSourceLabel,
  cleanupSummaryText,
  deriveCleanupView,
  filterOrphans,
  formatAge,
  formatRelativeFuture,
  formatRelativePast,
  isFailureOutcome,
  kindFilterLabel,
  kindsForFilter,
  mergeCleanupRunResults,
  rowPreviewFromResult,
  summarizeRunResult,
  type CleanupKindFilter,
  type CleanupTab,
  type RowPreviewOutcome,
} from "./cleanup-model.js";
import { ErrorMessage, Hint } from "./shared.js";

const ORPHAN_PREVIEW_COUNT = 8;
const RESULT_DETAIL_LIMIT = 6;
const KIND_FILTERS: readonly CleanupKindFilter[] = [
  "all",
  "review",
  "worktree",
  "workspace",
];

interface ConfirmCleanupAction {
  title: string;
  description: string;
  confirmLabel: string;
  path?: string;
  includesAuthoredCheckouts: boolean;
  execute: () => Promise<CleanupRunResult>;
}

interface LastRunState {
  result: CleanupRunResult;
  followUpConfirm?: ConfirmCleanupAction;
}

export function CleanupSection({
  hostId,
  onSelectEntry,
  onMutated,
}: {
  hostId: string;
  onSelectEntry: (selector: string) => void;
  onMutated: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const status = useResource(
    `cleanup:${hostId}`,
    () => rpc.call("cleanupStatus", { hostId }),
    30_000,
  );
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(
    null,
  );
  const [tabOverride, setTabOverride] = useState<CleanupTab | null>(null);
  const [kindFilter, setKindFilter] = useState<CleanupKindFilter>("all");
  const [orphanQuery, setOrphanQuery] = useState("");
  const [showAllOrphans, setShowAllOrphans] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string>();
  const [lastRun, setLastRun] = useState<LastRunState | null>(null);
  const [rowPreviews, setRowPreviews] = useState<
    Record<string, RowPreviewOutcome>
  >({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmAction, setConfirmAction] =
    useState<ConfirmCleanupAction | null>(null);

  const view = status.data ? deriveCleanupView(status.data) : null;
  const expanded =
    expandedOverride !== null
      ? expandedOverride
      : Boolean(view?.hasUrgentItems);
  const activeTab: CleanupTab = tabOverride ?? view?.defaultTab ?? "orphans";
  const busy = busyKey !== null;

  const filteredOrphans = view
    ? filterOrphans(view.orphans, kindFilter, orphanQuery)
    : [];
  const scopedOrphans = view ? filterOrphans(view.orphans, kindFilter, "") : [];
  const visibleOrphans =
    showAllOrphans || orphanQuery.trim()
      ? filteredOrphans
      : filteredOrphans.slice(0, ORPHAN_PREVIEW_COUNT);

  function openConfirm(action: ConfirmCleanupAction) {
    setConfirmAction(action);
    setConfirmOpen(true);
  }

  function recordRowPreviews(
    result: CleanupRunResult,
    selectors: readonly string[],
  ) {
    if (selectors.length === 0) return;
    setRowPreviews((previous) => {
      const next = { ...previous };
      for (const selector of selectors) {
        next[selector] = rowPreviewFromResult(result, selector);
      }
      return next;
    });
  }

  async function executeAction(
    key: string,
    runner: () => Promise<CleanupRunResult>,
    options: {
      previewSelectors?: readonly string[];
      makeFollowUpConfirm?: (
        result: CleanupRunResult,
      ) => ConfirmCleanupAction | undefined;
      showBanner?: boolean;
    } = {},
  ) {
    if (busy) return;
    setBusyKey(key);
    setActionError(undefined);
    try {
      const result = await runner();
      if (result.dryRun && options.previewSelectors) {
        recordRowPreviews(result, options.previewSelectors);
      }
      if (options.showBanner !== false) {
        setLastRun({
          result,
          followUpConfirm: options.makeFollowUpConfirm?.(result),
        });
      }
      if (!result.dryRun) {
        setRowPreviews((previous) => {
          const next = { ...previous };
          for (const item of [
            ...result.deleted,
            ...result.alreadyRemoved,
            ...result.blocked,
          ]) {
            delete next[item.selector];
          }
          return next;
        });
        status.refresh();
        if (result.deleted.length > 0 || result.alreadyRemoved.length > 0) {
          onMutated();
        }
      }
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyKey(null);
    }
  }

  async function runTargetedSelectors(
    items: readonly { kind: CleanupKind; selector: string }[],
    options: {
      dryRun: boolean;
      forceDue?: boolean;
      includeOrphans?: boolean;
      allUnused?: boolean;
    },
  ): Promise<CleanupRunResult> {
    const results: CleanupRunResult[] = [];
    for (const item of items) {
      results.push(
        await rpc.call("runCleanup", {
          hostId,
          dryRun: options.dryRun,
          ...(options.forceDue ? { forceDue: true } : {}),
          ...(options.includeOrphans ? { includeOrphans: true } : {}),
          ...(options.allUnused ? { allUnused: true } : {}),
          kinds: [item.kind],
          selector: item.selector,
        }),
      );
    }
    return mergeCleanupRunResults(hostId, options.dryRun, results);
  }

  function makeBlockedConfirm(
    items: readonly { kind: CleanupKind; selector: string; path: string }[],
  ): ConfirmCleanupAction {
    const single = items.length === 1 ? items[0] : undefined;
    return {
      title: single
        ? `Retry cleanup for ${single.selector}`
        : `Retry ${items.length} blocked checkouts`,
      description: single
        ? "Re-checks delete safety now and removes the checkout if its blockers are resolved."
        : "Re-checks delete safety for each blocked checkout and removes only the ones whose blockers are resolved.",
      confirmLabel: single ? "Retry cleanup" : `Retry ${items.length}`,
      path: single?.path,
      includesAuthoredCheckouts: items.some((item) => item.kind !== "review"),
      execute: () =>
        runTargetedSelectors(items, { dryRun: false, forceDue: true }),
    };
  }

  function makeQueuedConfirm(
    items: readonly { kind: CleanupKind; selector: string; path: string }[],
    options: { bypassGrace: boolean },
  ): ConfirmCleanupAction {
    const single = items.length === 1 ? items[0] : undefined;
    const label = single
      ? `Clean up ${single.selector}`
      : options.bypassGrace
        ? `Clean up ${items.length} queued checkouts now`
        : `Clean up ${items.length} due checkouts`;
    const description = single
      ? options.bypassGrace
        ? "Runs cleanup now without waiting for the remaining grace period."
        : "Runs cleanup for this queued checkout."
      : options.bypassGrace
        ? "Runs cleanup now for every queued checkout, including items still in their archive grace period."
        : "Runs cleanup for queued checkouts whose archive grace period has elapsed.";
    return {
      title: label,
      description,
      confirmLabel: single ? "Delete checkout" : "Clean up queued",
      path: single?.path,
      includesAuthoredCheckouts: items.some((item) => item.kind !== "review"),
      execute: () =>
        runTargetedSelectors(items, {
          dryRun: false,
          forceDue: options.bypassGrace,
        }),
    };
  }

  function makeOrphanRowConfirm(item: {
    kind: CleanupKind;
    selector: string;
    path: string;
  }): ConfirmCleanupAction {
    return {
      title: `Clean up ${item.selector}`,
      description:
        "Deletes this unreferenced checkout if it passes all safety checks.",
      confirmLabel: "Delete checkout",
      path: item.path,
      includesAuthoredCheckouts: item.kind !== "review",
      execute: () =>
        rpc.call("runCleanup", {
          hostId,
          dryRun: false,
          includeOrphans: true,
          allUnused: true,
          kinds: [item.kind],
          selector: item.selector,
        }),
    };
  }

  function makeOrphansBatchConfirm(
    filter: CleanupKindFilter,
    count: number,
  ): ConfirmCleanupAction {
    const kinds = kindsForFilter(filter);
    const scopeText =
      filter === "all"
        ? "reclaimable orphans"
        : `reclaimable ${kindFilterLabel(filter).toLowerCase()}`;
    return {
      title: `Clean up ${count} ${scopeText}`,
      description:
        "Checks every unreferenced checkout older than the configured orphan age and deletes only those that pass safety checks.",
      confirmLabel: "Clean up orphans",
      includesAuthoredCheckouts: kinds.some((kind) => kind !== "review"),
      execute: () =>
        rpc.call("runCleanup", {
          hostId,
          dryRun: false,
          includeOrphans: true,
          kinds,
        }),
    };
  }

  async function handleConfirmExecute() {
    if (!confirmAction || busy) return;
    const action = confirmAction;
    setConfirmOpen(false);
    await executeAction("confirm", action.execute);
  }

  const tabs: { id: CleanupTab; label: string; count: number | null }[] = [
    { id: "blocked", label: "Blocked", count: view?.blocked.length ?? null },
    { id: "queued", label: "Queued", count: view?.queued.length ?? null },
    { id: "orphans", label: "Orphans", count: view?.orphans.length ?? null },
    { id: "history", label: "History", count: view?.history.length ?? null },
  ];

  return (
    <section
      aria-label="Cleanup"
      className="overflow-hidden rounded-lg border border-border bg-card"
    >
      <div className="flex items-center gap-2 bg-muted/30 px-3 py-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? `cleanup-panel-${hostId}` : undefined}
          onClick={() => setExpandedOverride(!expanded)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span className="text-sm font-semibold text-foreground">Cleanup</span>
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {view ? (
              view.blocked.length > 0 ? (
                <>
                  <span className="font-medium text-destructive">
                    {view.blocked.length} blocked
                  </span>
                  {view.queued.length > 0 && `, ${view.queued.length} queued`}
                  {view.orphans.length > 0 &&
                    `, ${view.orphans.length} ${view.orphans.length === 1 ? "orphan" : "orphans"}`}
                </>
              ) : (
                cleanupSummaryText(view)
              )
            ) : status.error ? (
              <span className="text-destructive">Status unavailable</span>
            ) : (
              "Loading cleanup status…"
            )}
          </span>
        </button>
        <Hint label="Refresh cleanup status">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label="Refresh cleanup status"
            disabled={busy}
            onClick={status.refresh}
          >
            <Icon name="RotateCcw" className="size-3.5" aria-hidden="true" />
          </Button>
        </Hint>
      </div>

      {expanded && (
        <div id={`cleanup-panel-${hostId}`} className="border-t border-border">
          {(status.error || actionError) && (
            <div className="px-3 pt-3">
              <ErrorMessage message={status.error || actionError} />
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div
              className="flex flex-wrap items-center gap-1"
              role="tablist"
              aria-label="Cleanup categories"
            >
              {tabs.map((tab) => {
                const selected = activeTab === tab.id;
                const isBlockedAlert =
                  tab.id === "blocked" && (tab.count ?? 0) > 0;
                return (
                  <Button
                    key={tab.id}
                    type="button"
                    role="tab"
                    size="sm"
                    aria-selected={selected}
                    variant={selected ? "secondary" : "ghost"}
                    onClick={() => setTabOverride(tab.id)}
                  >
                    {tab.label}
                    {tab.count !== null && (
                      <span
                        className={`ml-1 text-xs tabular-nums ${isBlockedAlert ? "text-destructive" : "text-muted-foreground"}`}
                      >
                        {tab.count}
                      </span>
                    )}
                  </Button>
                );
              })}
            </div>

            {view && activeTab === "blocked" && view.blocked.length > 0 && (
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    const targets = view.blocked.map((entry) => entry.item);
                    void executeAction(
                      "preview-blocked",
                      () =>
                        runTargetedSelectors(targets, {
                          dryRun: true,
                          forceDue: true,
                        }),
                      {
                        previewSelectors: targets.map((item) => item.selector),
                        makeFollowUpConfirm: (result) =>
                          result.deleted.length > 0
                            ? makeBlockedConfirm(
                                result.deleted.map((item) => ({
                                  kind: item.kind,
                                  selector: item.selector,
                                  path: item.path,
                                })),
                              )
                            : undefined,
                      },
                    );
                  }}
                >
                  {busyKey === "preview-blocked" ? "Checking…" : "Preview"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    openConfirm(
                      makeBlockedConfirm(
                        view.blocked.map((entry) => entry.item),
                      ),
                    )
                  }
                >
                  Retry all…
                </Button>
              </div>
            )}

            {view && activeTab === "queued" && view.queued.length > 0 && (
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    const targets = view.queued.map((entry) => entry.item);
                    void executeAction(
                      "preview-queued",
                      () =>
                        runTargetedSelectors(targets, {
                          dryRun: true,
                          forceDue: true,
                        }),
                      {
                        previewSelectors: targets.map((item) => item.selector),
                        makeFollowUpConfirm: (result) =>
                          result.deleted.length > 0
                            ? makeQueuedConfirm(
                                result.deleted.map((item) => ({
                                  kind: item.kind,
                                  selector: item.selector,
                                  path: item.path,
                                })),
                                {
                                  bypassGrace:
                                    view.dueQueuedCount < view.queued.length,
                                },
                              )
                            : undefined,
                      },
                    );
                  }}
                >
                  {busyKey === "preview-queued" ? "Checking…" : "Preview"}
                </Button>
                {view.dueQueuedCount > 0 &&
                view.dueQueuedCount < view.queued.length ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                      >
                        Clean up
                        <Icon
                          name="ChevronDown"
                          className="size-3.5 text-muted-foreground"
                          aria-hidden="true"
                        />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onSelect={() =>
                          openConfirm(
                            makeQueuedConfirm(
                              view.queued
                                .filter((entry) => entry.isDue)
                                .map((entry) => entry.item),
                              { bypassGrace: false },
                            ),
                          )
                        }
                      >
                        Clean up due ({view.dueQueuedCount})…
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() =>
                          openConfirm(
                            makeQueuedConfirm(
                              view.queued.map((entry) => entry.item),
                              { bypassGrace: true },
                            ),
                          )
                        }
                      >
                        Clean up all queued ({view.queued.length})…
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      openConfirm(
                        makeQueuedConfirm(
                          view.queued.map((entry) => entry.item),
                          { bypassGrace: view.dueQueuedCount === 0 },
                        ),
                      )
                    }
                  >
                    {view.dueQueuedCount > 0
                      ? "Clean up due…"
                      : "Clean up now…"}
                  </Button>
                )}
              </div>
            )}

            {view && activeTab === "orphans" && (
              <div className="flex flex-wrap items-center gap-1.5">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label="Filter orphan kind"
                      disabled={busy}
                    >
                      {kindFilterLabel(kindFilter)}
                      <Icon
                        name="ChevronDown"
                        className="size-3.5 text-muted-foreground"
                        aria-hidden="true"
                      />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {KIND_FILTERS.map((filter) => (
                      <DropdownMenuItem
                        key={filter}
                        onSelect={() => {
                          setKindFilter(filter);
                          setShowAllOrphans(false);
                        }}
                      >
                        <Icon
                          name="Check"
                          className={`size-3.5 ${kindFilter === filter ? "opacity-100" : "opacity-0"}`}
                          aria-hidden="true"
                        />
                        {kindFilterLabel(filter)}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy || scopedOrphans.length === 0}
                  onClick={() => {
                    const kinds = kindsForFilter(kindFilter);
                    void executeAction(
                      "preview-orphans",
                      () =>
                        rpc.call("runCleanup", {
                          hostId,
                          dryRun: true,
                          includeOrphans: true,
                          kinds,
                        }),
                      {
                        previewSelectors: scopedOrphans.map(
                          (item) => item.selector,
                        ),
                        makeFollowUpConfirm: (result) =>
                          result.deleted.length > 0
                            ? makeOrphansBatchConfirm(
                                kindFilter,
                                result.deleted.length,
                              )
                            : undefined,
                      },
                    );
                  }}
                >
                  {busyKey === "preview-orphans" ? "Checking…" : "Preview"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || scopedOrphans.length === 0}
                  onClick={() =>
                    openConfirm(
                      makeOrphansBatchConfirm(kindFilter, scopedOrphans.length),
                    )
                  }
                >
                  Clean up orphans…
                </Button>
              </div>
            )}
          </div>

          {view &&
            activeTab === "orphans" &&
            view.orphans.length > ORPHAN_PREVIEW_COUNT && (
              <div className="border-b border-border/60 px-3 py-2">
                <Input
                  value={orphanQuery}
                  name="cleanup-orphan-search"
                  spellCheck={false}
                  onChange={(event) => setOrphanQuery(event.target.value)}
                  placeholder="Filter orphans by name or path…"
                  aria-label="Filter orphans"
                  className="h-8 text-xs"
                />
              </div>
            )}

          {lastRun && (
            <RunResultBanner
              state={lastRun}
              busy={busy}
              onConfirm={openConfirm}
              onDismiss={() => setLastRun(null)}
            />
          )}

          <div role="tabpanel">
            {!view ? (
              <p className="px-3 py-4 text-xs text-muted-foreground">
                {status.error
                  ? "Cleanup status is unavailable. Check the error above and refresh."
                  : "Loading cleanup status…"}
              </p>
            ) : activeTab === "blocked" ? (
              view.blocked.length === 0 ? (
                <p className="px-3 py-4 text-xs text-muted-foreground">
                  No blocked checkouts.
                </p>
              ) : (
                <ul className="divide-y divide-border/60">
                  {view.blocked.map((entry) => {
                    const rowKey = `blocked:${entry.item.selector}`;
                    const preview = rowPreviews[entry.item.selector];
                    return (
                      <li
                        key={entry.item.path}
                        className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 hover:bg-accent/40 sm:flex-nowrap"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <SelectorLabel
                            selector={entry.item.selector}
                            path={entry.item.path}
                            canInspect={entry.canInspect}
                            onSelectEntry={onSelectEntry}
                          />
                          <p className="break-words text-xs text-destructive">
                            {entry.reason}
                          </p>
                          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                            <Hint
                              label={new Date(
                                entry.item.dueAt,
                              ).toLocaleString()}
                            >
                              <span className="tabular-nums">
                                {entry.isDue
                                  ? "Due for retry"
                                  : `Next retry ${formatRelativeFuture(entry.item.dueAt).toLowerCase()}`}
                              </span>
                            </Hint>
                            {entry.retryExpiresAt !== null && (
                              <Hint
                                label={`Retries stop ${new Date(entry.retryExpiresAt).toLocaleString()}`}
                              >
                                <span className="tabular-nums">
                                  Retries{" "}
                                  {entry.retryExpiresAt <= Date.now()
                                    ? "ending"
                                    : `stop ${formatRelativeFuture(entry.retryExpiresAt).toLowerCase()}`}
                                </span>
                              </Hint>
                            )}
                          </div>
                          {preview && <RowPreviewLine preview={preview} />}
                        </div>
                        <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">
                          {cleanupKindLabel(entry.item.kind)}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            aria-label={`Preview ${entry.item.selector}`}
                            onClick={() =>
                              void executeAction(
                                `preview:${rowKey}`,
                                () =>
                                  rpc.call("runCleanup", {
                                    hostId,
                                    dryRun: true,
                                    forceDue: true,
                                    kinds: [entry.item.kind],
                                    selector: entry.item.selector,
                                  }),
                                {
                                  previewSelectors: [entry.item.selector],
                                  showBanner: false,
                                },
                              )
                            }
                          >
                            {busyKey === `preview:${rowKey}`
                              ? "Checking…"
                              : "Preview"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            aria-label={`Retry ${entry.item.selector}`}
                            onClick={() =>
                              openConfirm(makeBlockedConfirm([entry.item]))
                            }
                          >
                            Retry…
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : activeTab === "queued" ? (
              view.queued.length === 0 ? (
                <p className="px-3 py-4 text-xs text-muted-foreground">
                  No checkouts queued for cleanup.
                </p>
              ) : (
                <ul className="divide-y divide-border/60">
                  {view.queued.map((entry) => {
                    const rowKey = `queued:${entry.item.selector}`;
                    const preview = rowPreviews[entry.item.selector];
                    return (
                      <li
                        key={entry.item.path}
                        className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 hover:bg-accent/40 sm:flex-nowrap"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <SelectorLabel
                            selector={entry.item.selector}
                            path={entry.item.path}
                            canInspect={entry.canInspect}
                            onSelectEntry={onSelectEntry}
                          />
                          <p className="text-xs text-muted-foreground">
                            {cleanupSourceLabel(entry.item.source)}
                          </p>
                          {preview && <RowPreviewLine preview={preview} />}
                        </div>
                        <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">
                          {cleanupKindLabel(entry.item.kind)}
                        </span>
                        <Hint
                          label={`Scheduled for ${new Date(entry.item.dueAt).toLocaleString()}`}
                        >
                          <time
                            dateTime={new Date(entry.item.dueAt).toISOString()}
                            className="w-20 shrink-0 text-right text-xs tabular-nums text-muted-foreground"
                          >
                            {formatRelativeFuture(entry.item.dueAt)}
                          </time>
                        </Hint>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            aria-label={`Preview ${entry.item.selector}`}
                            onClick={() =>
                              void executeAction(
                                `preview:${rowKey}`,
                                () =>
                                  rpc.call("runCleanup", {
                                    hostId,
                                    dryRun: true,
                                    forceDue: true,
                                    kinds: [entry.item.kind],
                                    selector: entry.item.selector,
                                  }),
                                {
                                  previewSelectors: [entry.item.selector],
                                  showBanner: false,
                                },
                              )
                            }
                          >
                            {busyKey === `preview:${rowKey}`
                              ? "Checking…"
                              : "Preview"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            aria-label={`Clean up ${entry.item.selector}`}
                            onClick={() =>
                              openConfirm(
                                makeQueuedConfirm([entry.item], {
                                  bypassGrace: !entry.isDue,
                                }),
                              )
                            }
                          >
                            {entry.isDue ? "Clean up…" : "Clean up now…"}
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : activeTab === "orphans" ? (
              filteredOrphans.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-4 text-xs text-muted-foreground">
                  <span>
                    {orphanQuery.trim() || kindFilter !== "all"
                      ? "No matching orphans."
                      : "No reclaimable orphans older than the configured age."}
                  </span>
                  {(orphanQuery.trim() || kindFilter !== "all") && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setOrphanQuery("");
                        setKindFilter("all");
                      }}
                    >
                      Clear filter
                    </Button>
                  )}
                </div>
              ) : (
                <>
                  <ul className="divide-y divide-border/60">
                    {visibleOrphans.map((item) => {
                      const rowKey = `orphan:${item.selector}`;
                      const preview = rowPreviews[item.selector];
                      return (
                        <li
                          key={item.path}
                          className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 hover:bg-accent/40 sm:flex-nowrap"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <SelectorLabel
                              selector={item.selector}
                              path={item.path}
                              canInspect={item.canInspect}
                              onSelectEntry={onSelectEntry}
                            />
                            {item.subtitle && (
                              <p className="truncate font-mono text-xs text-muted-foreground">
                                {item.subtitle}
                              </p>
                            )}
                            {preview && <RowPreviewLine preview={preview} />}
                          </div>
                          <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">
                            {cleanupKindLabel(item.kind)}
                          </span>
                          <Hint
                            label={new Date(item.timestampMs).toLocaleString()}
                          >
                            <time
                              dateTime={new Date(
                                item.timestampMs,
                              ).toISOString()}
                              className="w-16 shrink-0 text-right text-xs tabular-nums text-muted-foreground"
                            >
                              {formatAge(item.timestampMs)}
                            </time>
                          </Hint>
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              aria-label={`Preview ${item.selector}`}
                              onClick={() =>
                                void executeAction(
                                  `preview:${rowKey}`,
                                  () =>
                                    rpc.call("runCleanup", {
                                      hostId,
                                      dryRun: true,
                                      includeOrphans: true,
                                      allUnused: true,
                                      kinds: [item.kind],
                                      selector: item.selector,
                                    }),
                                  {
                                    previewSelectors: [item.selector],
                                    showBanner: false,
                                  },
                                )
                              }
                            >
                              {busyKey === `preview:${rowKey}`
                                ? "Checking…"
                                : "Preview"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              aria-label={`Clean up ${item.selector}`}
                              onClick={() =>
                                openConfirm(makeOrphanRowConfirm(item))
                              }
                            >
                              Clean up…
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  {!orphanQuery.trim() &&
                    filteredOrphans.length > ORPHAN_PREVIEW_COUNT && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="w-full justify-start rounded-none border-t border-border px-3 text-muted-foreground"
                        onClick={() => setShowAllOrphans((value) => !value)}
                      >
                        {showAllOrphans
                          ? "Show fewer"
                          : `Show ${filteredOrphans.length - ORPHAN_PREVIEW_COUNT} more`}
                      </Button>
                    )}
                </>
              )
            ) : view.history.length === 0 ? (
              <p className="px-3 py-4 text-xs text-muted-foreground">
                No cleanup history yet.
              </p>
            ) : (
              <ul className="divide-y divide-border/60">
                {view.history.map((item) => {
                  const detailText = item.detail
                    ? cleanupSourceLabel(item.detail)
                    : null;
                  return (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 sm:flex-nowrap"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <SelectorLabel
                          selector={item.selector}
                          path={item.path}
                          canInspect={false}
                          onSelectEntry={onSelectEntry}
                        />
                        {detailText && (
                          <p className="break-words text-xs text-muted-foreground">
                            {detailText}
                          </p>
                        )}
                      </div>
                      <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">
                        {cleanupKindLabel(item.kind)}
                      </span>
                      <span
                        className={`w-28 shrink-0 text-right text-xs ${isFailureOutcome(item.outcome) ? "text-destructive" : "text-muted-foreground"}`}
                      >
                        {cleanupOutcomeLabel(item.outcome)}
                      </span>
                      <Hint label={new Date(item.finishedAt).toLocaleString()}>
                        <time
                          dateTime={new Date(item.finishedAt).toISOString()}
                          className="w-16 shrink-0 text-right text-xs tabular-nums text-muted-foreground"
                        >
                          {formatRelativePast(item.finishedAt)}
                        </time>
                      </Hint>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}

      <Dialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!busy) setConfirmOpen(open);
        }}
      >
        <DialogContent>
          {confirmAction && (
            <>
              <DialogHeader>
                <DialogTitle>{confirmAction.title}</DialogTitle>
                <DialogDescription>
                  {confirmAction.description}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-3">
                {confirmAction.path && (
                  <p className="break-all rounded-md bg-muted px-2.5 py-2 font-mono text-xs text-foreground">
                    {confirmAction.path}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  {confirmAction.includesAuthoredCheckouts
                    ? "Workforest runs non-forced safety checks on every worktree and workspace. Checkouts with uncommitted changes, unmerged branches, unmerged task lanes, active threads, or open terminals stay on disk."
                    : "Unreferenced PR review worktrees are removed directly. Checkouts used by active threads, open terminals, or pinned projects are skipped."}
                </p>
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setConfirmOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => void handleConfirmExecute()}
                >
                  {busy ? "Running…" : confirmAction.confirmLabel}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function SelectorLabel({
  selector,
  path,
  canInspect,
  onSelectEntry,
}: {
  selector: string;
  path: string;
  canInspect: boolean;
  onSelectEntry: (selector: string) => void;
}) {
  if (canInspect) {
    return (
      <Hint label={selector} path={path}>
        <button
          type="button"
          onClick={() => onSelectEntry(selector)}
          className="block max-w-full cursor-pointer truncate text-left text-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {selector}
        </button>
      </Hint>
    );
  }
  return (
    <Hint label={selector} path={path}>
      <span className="block max-w-full truncate text-sm font-medium text-foreground">
        {selector}
      </span>
    </Hint>
  );
}

function RowPreviewLine({ preview }: { preview: RowPreviewOutcome }) {
  const toneClass =
    preview.tone === "blocked" || preview.tone === "error"
      ? "text-destructive"
      : preview.tone === "safe"
        ? "text-foreground"
        : "text-muted-foreground";
  return <p className={`break-words text-xs ${toneClass}`}>{preview.text}</p>;
}

function RunResultBanner({
  state,
  busy,
  onConfirm,
  onDismiss,
}: {
  state: LastRunState;
  busy: boolean;
  onConfirm: (action: ConfirmCleanupAction) => void;
  onDismiss: () => void;
}) {
  const { result, followUpConfirm } = state;
  const blockedPreview = result.blocked.slice(0, RESULT_DETAIL_LIMIT);
  const errorsPreview = result.errors.slice(0, RESULT_DETAIL_LIMIT);
  const deletedPreview = result.deleted.slice(0, RESULT_DETAIL_LIMIT);
  return (
    <div
      role="status"
      className="space-y-2 border-b border-border bg-muted/30 px-3 py-2.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-medium text-foreground">
            {result.dryRun ? "Preview results" : "Cleanup finished"}
          </p>
          <p className="text-xs text-muted-foreground">
            {summarizeRunResult(result)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {result.dryRun && result.deleted.length > 0 && followUpConfirm && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => onConfirm(followUpConfirm)}
            >
              Delete {result.deleted.length} safe…
            </Button>
          )}
          <Hint label="Dismiss result">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7"
              aria-label="Dismiss cleanup result"
              onClick={onDismiss}
            >
              <Icon name="X" className="size-3.5" aria-hidden="true" />
            </Button>
          </Hint>
        </div>
      </div>

      {result.dryRun && deletedPreview.length > 0 && (
        <p className="break-words text-xs text-foreground">
          Ready to delete:{" "}
          {deletedPreview.map((item) => item.selector).join(", ")}
          {result.deleted.length > deletedPreview.length &&
            `, and ${result.deleted.length - deletedPreview.length} more`}
        </p>
      )}

      {blockedPreview.length > 0 && (
        <ul className="space-y-1">
          {blockedPreview.map((item) => (
            <li
              key={item.path}
              className="break-words text-xs text-destructive"
            >
              <span className="font-medium">{item.selector}:</span>{" "}
              {item.blockers.join("; ") ||
                "Blocked by Workforest delete safety checks"}
            </li>
          ))}
          {result.blocked.length > blockedPreview.length && (
            <li className="text-xs text-muted-foreground">
              And {result.blocked.length - blockedPreview.length} more blocked
            </li>
          )}
        </ul>
      )}

      {errorsPreview.length > 0 && (
        <ul className="space-y-1">
          {errorsPreview.map((item) => (
            <li
              key={item.path}
              className="break-words text-xs text-destructive"
            >
              <span className="font-medium">{item.selector}:</span> {item.error}
            </li>
          ))}
          {result.errors.length > errorsPreview.length && (
            <li className="text-xs text-muted-foreground">
              And {result.errors.length - errorsPreview.length} more errors
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
