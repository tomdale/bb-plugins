import { useMemo } from "react";
import {
  experimental_Icon as Icon,
  experimental_InfoList as InfoList,
  experimental_InfoSection as InfoSection,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "../components/ui/button.js";
import type { Run } from "./contracts.ts";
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

function RunRow({ run, position, onClick }: { run: Run; position?: number; onClick(): void }) {
  const status = runStatusLabel(run);
  const trailing = run.status === "queued" && position !== undefined
    ? `#${position}`
    : run.status === "running" || run.status === "completed"
      ? relativeAge(run.createdAt)
      : status;
  return (
    <li className="list-none">
      <ThreadContextCardRow
        leading={<RunGlyph status={run.status} />}
        label={run.title}
        trailing={trailing}
        title={`${run.title} (${status}): ${summaryForRun(run)}`}
        onClick={onClick}
      />
    </li>
  );
}

export function SubagentsCardSection({ threadId }: ExperimentalThreadContextCardProps) {
  const { orderedRuns, positions, summary } = useOrderedRuns(threadId);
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
          <RunRow run={run} position={run.queuePosition ?? positions.get(run.id)} onClick={() => open(run.id)} />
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

export function SubagentsBannerDetails({ threadId, collapseRef, isExpanded, onToggle }: ExperimentalThreadContextSegmentProps) {
  if (!isExpanded) return null;
  return <ActiveRuns threadId={threadId} collapseRef={collapseRef} onToggle={onToggle} />;
}

function ActiveRuns({ threadId, collapseRef, onToggle }: Pick<ExperimentalThreadContextSegmentProps, "threadId" | "collapseRef" | "onToggle">) {
  const { orderedRuns, positions } = useOrderedRuns(threadId);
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
        {orderedRuns.filter(runIsActive).map(run => (
          <RunRow
            key={run.id}
            run={run}
            position={run.queuePosition ?? positions.get(run.id)}
            onClick={() => open(run.id)}
          />
        ))}
      </ul>
    </div>
  );
}
