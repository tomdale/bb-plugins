import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type TurnItem =
  | { seq: number; kind: "message"; text: string }
  | { seq: number; kind: "tool"; name: string };

export interface TurnOperation {
  operation: string;
  status: string;
  metadata: Record<string, unknown>;
}

export interface TurnFacts {
  turnId: string;
  startedSeq: number | null;
  /** Highest event sequence observed in this turn. */
  maxSeq: number;
  completion: "completed" | "failed" | "interrupted" | null;
  items: TurnItem[];
  operations: TurnOperation[];
}

export interface TurnWindow {
  /** Confirmed top-level turns ordered by descending `startedSeq` (newest first). */
  turns: TurnFacts[];
  /** Partial unverified turn at the page cap when `turn/started` was not reached, kept separate from confirmed turns. */
  partialNewestTurn?: TurnFacts | null;
  /** False when the page cap was reached before reading all turns in the window. */
  exhaustive: boolean;
}

const EVENT_TYPES = ["turn/started", "turn/completed", "item/completed", "system/operation"] as const;
const PAGE_SIZE = 100;
export const MAX_TURNS = 3;
const MAX_PAGES = 20;

const IGNORED_ITEM_TYPES = new Set([
  "reasoning",
  "userMessage",
  "plan",
  "planSteps",
  "contextCompaction",
]);

function recordFromUnknown(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Reads up to `MAX_TURNS` recent top-level turns for `threadId` after `sinceSeq`
 * using paginated descending event queries, skipping delta noise and delegated
 * sub-agent items (`parentToolCallId`), and ordering confirmed turns strictly by
 * descending `startedSeq`.
 */
export async function readRecentTurns(
  sdk: BbPluginApi["sdk"],
  threadId: string,
  sinceSeq: number | null,
): Promise<TurnWindow> {
  const maxTurns = sinceSeq === null ? 1 : MAX_TURNS;
  const byTurn = new Map<string, TurnFacts>();
  const nestedTurnIds = new Set<string>();
  let topLevelStarted = 0;
  let beforeSeq: string | undefined;
  let exhaustive = true;

  const ensureTurn = (turnId: string, seq: number): TurnFacts => {
    let entry = byTurn.get(turnId);
    if (!entry) {
      entry = { turnId, startedSeq: null, maxSeq: seq, completion: null, items: [], operations: [] };
      byTurn.set(turnId, entry);
    } else if (seq > entry.maxSeq) {
      entry.maxSeq = seq;
    }
    return entry;
  };

  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await sdk.threads.events.list({
      threadId,
      types: [...EVENT_TYPES],
      order: "desc",
      limit: String(PAGE_SIZE),
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      ...(sinceSeq !== null && sinceSeq > 0 ? { afterSeq: String(sinceSeq) } : {}),
    });
    if (rows.length === 0) break;

    for (const row of rows) {
      if (row.scope.kind !== "turn") continue;
      const turnId = row.scope.turnId;
      if (row.type === "turn/started") {
        const data = recordFromUnknown(row.data);
        if (data.parentToolCallId) {
          nestedTurnIds.add(turnId);
          continue;
        }
        const turn = ensureTurn(turnId, row.seq);
        if (turn.startedSeq === null) {
          turn.startedSeq = row.seq;
          topLevelStarted++;
        }
        if (topLevelStarted >= maxTurns) break;
        continue;
      }
      if (row.type === "turn/completed") {
        const data = recordFromUnknown(row.data);
        const status = data.status;
        if (status === "completed" || status === "failed" || status === "interrupted") {
          const turn = ensureTurn(turnId, row.seq);
          if (turn.completion === null) turn.completion = status;
        }
        continue;
      }
      if (row.type === "system/operation") {
        const data = recordFromUnknown(row.data);
        if (typeof data.operation === "string" && typeof data.status === "string") {
          const turn = ensureTurn(turnId, row.seq);
          turn.operations.push({
            operation: data.operation,
            status: data.status,
            metadata: recordFromUnknown(data.metadata),
          });
        }
        continue;
      }
      if (row.type === "item/completed") {
        const data = recordFromUnknown(row.data);
        const item = recordFromUnknown(data.item);
        if (item.parentToolCallId) continue;
        const type = typeof item.type === "string" ? item.type : "";
        if (!type || IGNORED_ITEM_TYPES.has(type)) continue;
        const turn = ensureTurn(turnId, row.seq);
        if (type === "agentMessage") {
          const text = typeof item.text === "string" ? item.text : "";
          turn.items.push({ seq: row.seq, kind: "message", text });
        } else {
          const name = type === "toolCall" && typeof item.tool === "string" ? item.tool : type;
          turn.items.push({ seq: row.seq, kind: "tool", name });
        }
      }
    }

    if (topLevelStarted >= maxTurns || rows.length < PAGE_SIZE) break;
    const oldest = rows[rows.length - 1]!;
    if (sinceSeq !== null && oldest.seq <= sinceSeq + 1) break;
    beforeSeq = String(oldest.seq);
    if (page === MAX_PAGES - 1) exhaustive = false;
  }

  const confirmed: TurnFacts[] = [];
  const unconfirmed: TurnFacts[] = [];

  for (const turn of byTurn.values()) {
    if (nestedTurnIds.has(turn.turnId)) continue;
    turn.items.sort((a, b) => a.seq - b.seq);
    turn.operations.reverse();
    if (turn.startedSeq !== null) {
      confirmed.push(turn);
    } else if (!exhaustive && turn.items.length > 0) {
      unconfirmed.push(turn);
    }
  }

  confirmed.sort((a, b) => b.startedSeq! - a.startedSeq!);
  const turns = confirmed.slice(0, maxTurns);

  let partialNewestTurn: TurnFacts | null = null;
  if (!exhaustive && unconfirmed.length > 0) {
    unconfirmed.sort((a, b) => b.maxSeq - a.maxSeq);
    const candidate = unconfirmed[0]!;
    const latestConfirmedSeq = turns[0]?.maxSeq ?? -1;
    if (candidate.maxSeq > latestConfirmedSeq) {
      partialNewestTurn = candidate;
    }
  }

  return { turns, partialNewestTurn, exhaustive };
}
