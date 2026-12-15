import { useMemo } from "react";
import {
  experimental_Icon as Icon,
  experimental_InfoList as InfoList,
  experimental_InfoSection as InfoSection,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useProviders as useProviders,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "../components/ui/button.js";
import { cn } from "../lib/utils.js";
import type { Run } from "./contracts.ts";
import {
  CompactRunExecution,
  useCatalogModelLabels,
  type CatalogModelLabels,
  type ProviderDirectory,
} from "./execution-display.tsx";
import { Hint } from "./hint.tsx";
import { useRuns } from "./hooks.ts";
import { useOpenSubagents } from "./run-selection.ts";
import {
  compareQueueOrder,
  queuePositions,
  relativeAge,
  runIsActive,
  runIsQueued,
  runIsWorking,
  runStatusLabel,
  summarizeRuns,
  summaryForRun,
  summaryLine,
} from "./status.ts";

function activeSummary(runs: readonly Run[]): string {
  const { working, queued } = summarizeRuns(runs);
  return summaryLine({ working, queued, failed: 0, settled: 0 });
}

function useOrderedRuns(threadId: string) {
  const { runs } = useRuns(threadId);
  return useMemo(() => ({
    orderedRuns: [
      ...runs.filter(runIsWorking).sort((a, b) => b.createdAt - a.createdAt),
      ...runs.filter(runIsQueued).sort(compareQueueOrder),
      ...runs.filter(run => !runIsActive(run)).sort((a, b) => b.createdAt - a.createdAt),
    ],
    positions: queuePositions(runs),
    summary: activeSummary(runs),
  }), [runs]);
}

const statusIcons = {
  queued: "Clock",
  completed: "Check",
  failed: "CircleX",
  "timed-out": "CircleX",
  killed: "Square",
} as const;

function RunGlyph({ status }: { status: Run["status"] }) {
  if (status === "starting" || status === "running" || status === "winding-down") {
    return <ThreadStatusGlyph indicator="runtime" size="compact" />;
  }
  return <Icon name={statusIcons[status]} className="size-3.5" aria-hidden />;
}

function RunRow({
  run,
  position,
  providers,
  catalogLabels,
  onClick,
}: {
  run: Run;
  position?: number;
  providers: ProviderDirectory;
  catalogLabels: CatalogModelLabels;
  onClick(): void;
}) {
  const status = runStatusLabel(run);
  const trailing = run.status === "queued" && position !== undefined
    ? `#${position}`
    : run.status === "running" || run.status === "completed"
      ? relativeAge(run.createdAt)
      : status;
  const hasExecution = Boolean(run.providerId?.trim() || run.model?.trim());
  return (
    <li className="list-none">
      <button
        type="button"
        data-thread-context-card-row=""
        title={`${run.title} (${status}): ${summaryForRun(run)}`}
        onClick={onClick}
        className={cn(
          "flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-md px-2 text-left transition-colors hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none",
          hasExecution
            ? "py-1 max-md:pointer-coarse:py-2"
            : "min-h-6.5 justify-center py-1 max-md:pointer-coarse:min-h-9",
        )}
      >
        <span className="flex w-full min-w-0 items-center gap-2 text-xs leading-4 text-foreground">
          <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground max-md:pointer-coarse:size-4 [&>*]:max-h-full [&>*]:max-w-full">
            <RunGlyph status={run.status} />
          </span>
          <span className="min-w-0 flex-1 truncate">{run.title}</span>
          <span
            data-thread-context-card-row-trailing=""
            className="ml-auto flex shrink-0 items-center gap-1 text-xs leading-4 tabular-nums text-muted-foreground"
          >
            {trailing}
          </span>
        </span>
        {hasExecution ? (
          <CompactRunExecution
            run={run}
            providers={providers}
            catalogLabels={catalogLabels}
            className="pl-[22px] max-md:pointer-coarse:pl-6"
          />
        ) : null}
      </button>
    </li>
  );
}

export function SubagentsCardSection({ threadId, environment }: ExperimentalThreadContextCardProps) {
  const { orderedRuns, positions, summary } = useOrderedRuns(threadId);
  const { providers } = useProviders();
  const catalogLabels = useCatalogModelLabels(orderedRuns, environment?.id);
  const open = useOpenSubagents(threadId);
  if (orderedRuns.length === 0) return null;
  return (
    <InfoSection
      label="Subagents"
      count={orderedRuns.length}
      accessory={summary ? (
        <span className="ml-2 min-w-0 truncate text-xs leading-5 font-normal text-muted-foreground tabular-nums">
          {summary}
        </span>
      ) : undefined}
      trailing={(
        <Hint label="Open Subagents">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="-mr-1 -my-0.5 size-6 shrink-0 text-muted-foreground [&_[data-icon-root]]:size-3.5 max-md:pointer-coarse:-my-2 max-md:pointer-coarse:size-9"
            aria-label="Open Subagents"
            onClick={() => open(null)}
          >
            <Icon name="ExternalLink" aria-hidden />
          </Button>
        </Hint>
      )}
    >
      <InfoList
        items={orderedRuns}
        getKey={run => run.id}
        limit={4}
        renderItem={run => (
          <RunRow
            run={run}
            position={run.queuePosition ?? positions.get(run.id)}
            providers={providers}
            catalogLabels={catalogLabels}
            onClick={() => open(run.id)}
          />
        )}
      />
    </InfoSection>
  );
}

export function useSubagentsBannerVisible({ threadId }: ExperimentalThreadContextSegmentInput) {
  const { runs } = useRuns(threadId);
  return runs.some(runIsActive);
}

export function SubagentsBannerSummary({ threadId, toggleRef, isExpanded, onToggle }: ExperimentalThreadContextSegmentProps) {
  const { runs } = useRuns(threadId);
  const summary = activeSummary(runs);
  if (!summary) return null;
  return (
    <Button
      ref={toggleRef}
      type="button"
      variant="ghost"
      size="sm"
      className="h-6 gap-1.5 px-1.5"
      aria-expanded={isExpanded}
      onClick={onToggle}
    >
      <Icon name="Bot" aria-hidden />
      {summary}
      <Icon name={isExpanded ? "ChevronUp" : "ChevronDown"} aria-hidden />
    </Button>
  );
}

export function SubagentsBannerAction({ threadId }: ExperimentalThreadContextSegmentProps) {
  const open = useOpenSubagents(threadId);
  return (
    <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5" aria-label="Open Subagents" onClick={() => open(null)}>
      Open
    </Button>
  );
}

export function SubagentsBannerDetails({ threadId, environment, collapseRef, isExpanded, onToggle }: ExperimentalThreadContextSegmentProps) {
  if (!isExpanded) return null;
  return <ActiveRuns threadId={threadId} environment={environment} collapseRef={collapseRef} onToggle={onToggle} />;
}

function ActiveRuns({
  threadId,
  environment,
  collapseRef,
  onToggle,
}: Pick<ExperimentalThreadContextSegmentProps, "threadId" | "environment" | "collapseRef" | "onToggle">) {
  const { orderedRuns, positions } = useOrderedRuns(threadId);
  const activeRuns = useMemo(() => orderedRuns.filter(runIsActive), [orderedRuns]);
  const { providers } = useProviders();
  const catalogLabels = useCatalogModelLabels(activeRuns, environment?.id);
  const open = useOpenSubagents(threadId);
  return (
    <div className="px-2 pb-1">
      <div className="flex justify-end">
        <Hint label="Collapse subagents">
          <Button ref={collapseRef} type="button" variant="ghost" size="icon" className="size-6" aria-label="Collapse subagents" onClick={onToggle}>
            <Icon name="ChevronUp" aria-hidden />
          </Button>
        </Hint>
      </div>
      <ul className="max-h-40 overflow-y-auto" aria-label="Active subagents">
        {activeRuns.map(run => (
          <RunRow
            key={run.id}
            run={run}
            position={run.queuePosition ?? positions.get(run.id)}
            providers={providers}
            catalogLabels={catalogLabels}
            onClick={() => open(run.id)}
          />
        ))}
      </ul>
    </div>
  );
}
