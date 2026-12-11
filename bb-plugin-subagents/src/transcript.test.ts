import { describe, expect, it } from "vitest";
import { readRecentTurns } from "./transcript.ts";

interface Row {
  id: string;
  scope: { kind: "turn"; turnId: string } | { kind: "thread" };
  threadId: string;
  seq: number;
  createdAt: number;
  type: string;
  data: Record<string, unknown>;
}

function makeSdk(rows: Row[]) {
  return {
    threads: {
      events: {
        list: async (args: {
          types?: string[];
          order?: "asc" | "desc";
          limit?: string;
          beforeSeq?: string;
          afterSeq?: string;
        }) => {
          let filtered = [...rows];
          if (args.types) {
            const allowed = new Set(args.types);
            filtered = filtered.filter(r => allowed.has(r.type));
          }
          if (args.afterSeq !== undefined) filtered = filtered.filter(r => r.seq > Number(args.afterSeq));
          if (args.beforeSeq !== undefined) filtered = filtered.filter(r => r.seq < Number(args.beforeSeq));
          filtered.sort((a, b) => (args.order === "desc" ? b.seq - a.seq : a.seq - b.seq));
          return filtered.slice(0, args.limit ? Number(args.limit) : filtered.length);
        },
      },
    },
  } as never;
}

function row(seq: number, turnId: string, type: string, data: Record<string, unknown>): Row {
  return { id: `e-${seq}`, scope: { kind: "turn", turnId }, threadId: "t", seq, createdAt: seq, type, data };
}

describe("readRecentTurns", () => {
  it("orders confirmed top-level turns by descending startedSeq even when a later event belongs to an older turn", async () => {
    const rows: Row[] = [
      row(1, "old", "turn/started", {}),
      row(2, "old", "item/completed", { item: { type: "agentMessage", text: "old report" } }),
      row(3, "old", "turn/completed", { status: "completed" }),
      row(4, "new", "turn/started", {}),
      row(5, "new", "item/completed", { item: { type: "agentMessage", text: "new report" } }),
      row(6, "new", "turn/completed", { status: "completed" }),
      // Late operation scoped to the older turn
      row(7, "old", "system/operation", { operation: "cleanup", status: "completed", metadata: {} }),
    ];
    const window = await readRecentTurns(makeSdk(rows), "t", 0);
    expect(window.turns.map(t => t.turnId)).toEqual(["new", "old"]);
    expect(window.turns[0]!.items[0]).toMatchObject({ kind: "message", text: "new report" });
  });

  it("excludes nested turns and keeps unverified page-cap turns separate from confirmed turns", async () => {
    const rows: Row[] = [
      row(1, "root-1", "turn/started", {}),
      row(2, "root-1", "item/completed", { item: { type: "agentMessage", text: "root reply" } }),
      row(3, "nested-1", "turn/started", { parentToolCallId: "tc-1" }),
      row(4, "nested-1", "item/completed", { item: { type: "agentMessage", text: "nested reply", parentToolCallId: "tc-1" } }),
      row(5, "root-1", "turn/completed", { status: "completed" }),
    ];
    const window = await readRecentTurns(makeSdk(rows), "t", 0);
    expect(window.turns.map(t => t.turnId)).toEqual(["root-1"]);
    expect(window.turns[0]!.items).toHaveLength(1);

    // Exhaust 20 pages of 100 items without hitting turn/started -> lands in partialNewestTurn
    const huge: Row[] = Array.from({ length: 2050 }, (_, i) =>
      row(i + 10, "giant", "item/completed", { item: { type: "toolCall", tool: "read" } }),
    );
    huge.push(row(2060, "giant", "item/completed", { item: { type: "agentMessage", text: "Final giant report." } }));
    const partial = await readRecentTurns(makeSdk(huge), "t", 0);
    expect(partial.exhaustive).toBe(false);
    expect(partial.turns).toEqual([]);
    expect(partial.partialNewestTurn?.turnId).toBe("giant");
    expect(partial.partialNewestTurn?.items.at(-1)).toMatchObject({ kind: "message", text: "Final giant report." });
  });
});
