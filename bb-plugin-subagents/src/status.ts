import type { BatchSummary, Run } from "./contracts.ts";

/** A run holding an active execution slot. */
export function runIsWorking(run: Pick<Run, "status">): boolean {
  return run.status === "starting" || run.status === "running" || run.status === "winding-down";
}

/** A run waiting in the per-root queue for a working slot. */
export function runIsQueued(run: Pick<Run, "status">): boolean {
  return run.status === "queued";
}

/** A run that is either working or queued. */
export function runIsActive(run: Pick<Run, "status">): boolean {
  return runIsWorking(run) || runIsQueued(run);
}

/** Priority order for queued runs: deeper work first, then durable enqueue sequence (or oldest queued for legacy rows). */
export function compareQueueOrder(
  a: Pick<Run, "depth" | "queuedAt" | "createdAt" | "id"> & { queueSeq?: number | null },
  b: Pick<Run, "depth" | "queuedAt" | "createdAt" | "id"> & { queueSeq?: number | null },
): number {
  if (a.depth !== b.depth) return b.depth - a.depth;
  const aSeq = a.queueSeq ?? null;
  const bSeq = b.queueSeq ?? null;
  if (aSeq !== null && bSeq !== null && aSeq !== bSeq) return aSeq - bSeq;
  if (aSeq !== null && bSeq === null) return 1;
  if (aSeq === null && bSeq !== null) return -1;
  const aAt = a.queuedAt ?? a.createdAt;
  const bAt = b.queuedAt ?? b.createdAt;
  if (aAt !== bAt) return aAt - bAt;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id.localeCompare(b.id);
}

/** 1-based queue position per queued run within each root thread. */
export function queuePositions(
  runs: readonly (Pick<Run, "id" | "rootThreadId" | "control" | "status" | "depth" | "queuedAt" | "createdAt"> & {
    queueSeq?: number | null;
  })[],
): Map<string, number> {
  const byRoot = new Map<
    string,
    (Pick<Run, "id" | "rootThreadId" | "control" | "status" | "depth" | "queuedAt" | "createdAt"> & {
      queueSeq?: number | null;
    })[]
  >();
  for (const run of runs) {
    if (run.control !== "agent" || run.status !== "queued") continue;
    const list = byRoot.get(run.rootThreadId) ?? [];
    list.push(run);
    byRoot.set(run.rootThreadId, list);
  }
  const positions = new Map<string, number>();
  for (const list of byRoot.values()) {
    list.sort(compareQueueOrder);
    for (let i = 0; i < list.length; i++) {
      positions.set(list[i]!.id, i + 1);
    }
  }
  return positions;
}

export function relativeAge(createdAt: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - createdAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function summaryForRun(run: Run): string {
  if (run.statusSummary.trim()) return run.statusSummary;
  return extractOneSentenceSummary(run.output || run.error || run.task, run.title);
}

export function runStatusLabel(run: Pick<Run, "status">): string {
  switch (run.status) {
    case "queued":
      return "Queued";
    case "starting":
      return "Starting";
    case "running":
      return "Running";
    case "winding-down":
      return "Wrapping up";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "killed":
      return "Stopped";
    case "timed-out":
      return "Timed out";
  }
}

export function runStatusGlyph(run: Pick<Run, "status">): string {
  switch (run.status) {
    case "queued":
      return "⋯";
    case "starting":
      return "◌";
    case "running":
    case "winding-down":
      return "↻";
    case "completed":
      return "✓";
    case "failed":
    case "timed-out":
      return "✕";
    case "killed":
      return "■";
  }
}

/**
 * Row state note shown only when the group heading + glyph do not already state
 * the exact condition (Queued or Starting in Active; Failed, Stopped, or Timed out in Inactive).
 */
export function runStateNote(run: Pick<Run, "status">): string {
  switch (run.status) {
    case "queued":
      return "Queued";
    case "starting":
      return "Starting";
    case "failed":
      return "Failed";
    case "killed":
      return "Stopped";
    case "timed-out":
      return "Timed out";
    case "running":
    case "winding-down":
    case "completed":
      return "";
  }
}

export function stripModelBrandPrefix(label: string, brandPrefix?: string): string {
  if (!brandPrefix) return label;
  return label.toLowerCase().startsWith(brandPrefix.toLowerCase())
    ? label.slice(brandPrefix.length).trimStart()
    : label;
}

export function splitModelLabelTag(label: string): { base: string; tag: string | null } {
  const match = label.match(/^(.*\S)\s*\(([^()]+)\)$/u);
  if (!match) return { base: label, tag: null };
  return { base: match[1]!, tag: match[2]! };
}

/**
 * Formats a model identifier or display name the way BB's model picker trigger
 * shows it (for example "gpt-6.1-sol" -> "GPT-6.1 Sol", "claude-opus-4-6" -> "Claude Opus 4.6").
 */
export function formatModelDisplayName(
  model: string | null | undefined,
  brandPrefix?: string,
): string {
  const raw = model?.trim();
  if (!raw) return "Default model";
  if (raw.includes(" ")) return stripModelBrandPrefix(raw, brandPrefix);
  const slug = raw.split("/").pop() || raw;
  const parts = slug.split("-");
  const formattedParts = parts.map(part => {
    if (part.toLowerCase() === "gpt") return "GPT";
    if (/^\d+(\.\d+)*$/.test(part)) return part;
    if (/^[a-z]\d+(\.\d+)*$/i.test(part)) return part.toUpperCase();
    if (/^[a-z]+$/i.test(part)) {
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    }
    return part;
  });

  // Join "GPT" + version with a hyphen ("GPT-6.1 Sol", "GPT-5.4"), and join
  // trailing numeric version segments on Claude/other models with "." ("Claude Opus 4.6").
  const tokens: string[] = [];
  for (let i = 0; i < formattedParts.length; i++) {
    const current = formattedParts[i]!;
    const prev = tokens[tokens.length - 1];
    if (prev === "GPT" && /^\d/.test(current)) {
      tokens[tokens.length - 1] = `GPT-${current}`;
    } else if (prev && /^\d+$/.test(prev) && /^\d+$/.test(current)) {
      tokens[tokens.length - 1] = `${prev}.${current}`;
    } else {
      tokens.push(current);
    }
  }
  return stripModelBrandPrefix(tokens.join(" "), brandPrefix);
}

const STANDARD_REASONING_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  ultracode: "Ultracode",
  max: "Max",
  ultra: "Ultra",
};

export function reasoningLevelLabel(
  level: string | null | undefined,
  declaredLevels?: readonly { id: string; label?: string }[],
  effortLabel?: string,
): string | null {
  const raw = level?.trim();
  if (!raw) return null;
  if (effortLabel) return effortLabel;
  const declared = declaredLevels?.find(option => option.id === raw);
  if (declared?.label) return declared.label;
  const standard = STANDARD_REASONING_LABELS[raw.toLowerCase()];
  if (standard) return standard;
  const words = raw.split(/[\s_-]+/u).filter(Boolean);
  return words.length === 0
    ? raw
    : words.map(word => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join(" ");
}

const SUMMARY_MAX = 160;
const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });

/** Strips reply wrappers, code fences, headings and emphasis markers; collapses whitespace. */
function plainText(text: string): string {
  return text
    .replace(/^:{3,}reply[^\n]*$/gm, "")
    .replace(/^:{3,}$/gm, "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#+\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Clips to the summary length and ends with terminal punctuation. */
function finishSummary(sentence: string, fallback: string): string {
  const candidate = sentence.trim();
  if (!candidate) return fallback;
  const clipped =
    candidate.length > SUMMARY_MAX ? `${candidate.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : candidate;
  return /[.!?…]$/.test(clipped) ? clipped : `${clipped}.`;
}

/**
 * Extracts a clean one-sentence plain-text summary (at most 160 chars): the
 * last sentence of assistant output or a task prompt. Sentence boundaries come
 * from `Intl.Segmenter`, which knows that the period in "2.7h" ends nothing.
 */
export function extractOneSentenceSummary(text: string, fallback = "Working in the background."): string {
  const sentences = [...sentenceSegmenter.segment(plainText(text))]
    .map(part => part.segment.trim())
    .filter(Boolean);
  return finishSummary(sentences.at(-1) ?? "", fallback);
}

/**
 * Cleans text that is already a summary, such as a model's reply to "write one
 * sentence": it is shown whole, clipped to the summary length, with no attempt
 * to pick a sentence out of it.
 */
export function tidySummary(text: string, fallback = "Working in the background."): string {
  return finishSummary(plainText(text), fallback);
}

export interface RunTreeNode {
  run: Run;
  children: RunTreeNode[];
}

export type PanelTreeItem =
  | { kind: "run"; node: RunTreeNode }
  | { kind: "batch"; batch: BatchSummary; nodes: RunTreeNode[] };

export function subtreeIsActive(node: RunTreeNode): boolean {
  if (runIsActive(node.run)) return true;
  return node.children.some(subtreeIsActive);
}

/**
 * Groups sibling tree nodes that belong to the same `subagent_batch` into a
 * single `PanelTreeItem` (ordered by `batchIndex`), keeping standalone runs untouched.
 */
export function groupBatchNodes(
  nodes: readonly RunTreeNode[],
  batchesById: ReadonlyMap<string, BatchSummary>,
): PanelTreeItem[] {
  const items: PanelTreeItem[] = [];
  const grouped = new Map<string, { kind: "batch"; batch: BatchSummary; nodes: RunTreeNode[] }>();
  for (const node of nodes) {
    const batchId = node.run.batchId;
    const batch = batchId ? batchesById.get(batchId) : undefined;
    if (!batch) {
      items.push({ kind: "run", node });
      continue;
    }
    let entry = grouped.get(batch.id);
    if (!entry) {
      entry = { kind: "batch", batch, nodes: [] };
      grouped.set(batch.id, entry);
      items.push(entry);
    }
    entry.nodes.push(node);
  }
  for (const entry of grouped.values()) {
    entry.nodes.sort((a, b) => (a.run.batchIndex ?? 0) - (b.run.batchIndex ?? 0));
  }
  return items;
}

export function panelItemIsActive(item: PanelTreeItem): boolean {
  if (item.kind === "run") return subtreeIsActive(item.node);
  return (
    item.batch.state === "ready" ||
    item.batch.state === "open" ||
    item.nodes.some(subtreeIsActive)
  );
}

/**
 * Reconstructs parent -> child trees from `ownerThreadId` and `threadId`,
 * ordering siblings newest-first, and groups root trees into Active (any node
 * in the subtree is working or queued) followed by Inactive (all nodes settled).
 */
export function buildRunTrees(runs: readonly Run[]): {
  rootNodes: RunTreeNode[];
  activeTrees: RunTreeNode[];
  inactiveTrees: RunTreeNode[];
  parentById: Map<string, Run>;
  childrenById: Map<string, Run[]>;
} {
  const ordered = [...runs].sort((a, b) => b.createdAt - a.createdAt);
  const byThreadId = new Map<string, Run>();
  for (const run of ordered) {
    if (run.threadId) byThreadId.set(run.threadId, run);
  }
  const parentById = new Map<string, Run>();
  const childrenById = new Map<string, Run[]>();
  const roots: Run[] = [];

  for (const run of ordered) {
    const parent = byThreadId.get(run.ownerThreadId);
    if (parent && parent.id !== run.id) {
      parentById.set(run.id, parent);
      const list = childrenById.get(parent.id) ?? [];
      list.push(run);
      childrenById.set(parent.id, list);
    } else {
      roots.push(run);
    }
  }

  const visited = new Set<string>();
  const buildNode = (run: Run): RunTreeNode => {
    visited.add(run.id);
    const kids = (childrenById.get(run.id) ?? []).filter(child => !visited.has(child.id));
    return { run, children: kids.map(buildNode) };
  };

  const rootNodes = roots.map(buildNode);
  for (const run of ordered) {
    if (!visited.has(run.id)) rootNodes.push(buildNode(run));
  }

  const activeTrees = rootNodes.filter(subtreeIsActive);
  const inactiveTrees = rootNodes.filter(node => !subtreeIsActive(node));
  return { rootNodes, activeTrees, inactiveTrees, parentById, childrenById };
}

export interface RunSummary {
  /** Working runs the agent controls. */
  working: number;
  /** Runs queued for an available working slot. */
  queued: number;
  /** Runs that ended in failure, kill, or timeout. */
  failed: number;
  /** Runs that ended successfully. */
  settled: number;
}

export function summarizeRuns(runs: readonly Pick<Run, "status">[]): RunSummary {
  const summary: RunSummary = { working: 0, queued: 0, failed: 0, settled: 0 };
  for (const run of runs) {
    if (runIsWorking(run)) summary.working++;
    else if (runIsQueued(run)) summary.queued++;
    else if (run.status === "completed") summary.settled++;
    else summary.failed++;
  }
  return summary;
}

export function summaryLine(summary: RunSummary): string {
  const parts: string[] = [];
  if (summary.working > 0) parts.push(`${summary.working} running`);
  if (summary.queued > 0) parts.push(`${summary.queued} queued`);
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  if (summary.settled > 0) parts.push(`${summary.settled} completed`);
  return parts.join(" · ");
}
