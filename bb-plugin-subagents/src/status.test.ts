import { describe, expect, it } from "vitest";
import {
  compareQueueOrder,
  extractOneSentenceSummary,
  queuePositions,
  runIsActive,
  runIsQueued,
  runIsWorking,
  runStateNote,
  runStatusGlyph,
  runStatusLabel,
  summarizeRuns,
  summaryLine,
  tidySummary,
} from "./status.ts";

describe("winding-down and queued runs", () => {
  it("counts working and queued runs separately while treating both as active", () => {
    expect(runIsWorking({ status: "winding-down" })).toBe(true);
    expect(runIsWorking({ status: "queued" })).toBe(false);
    expect(runIsQueued({ status: "queued" })).toBe(true);
    expect(runIsActive({ status: "queued" })).toBe(true);
    expect(runStatusLabel({ status: "winding-down" })).toBe("Wrapping up");
    expect(runStatusLabel({ status: "queued" })).toBe("Queued");
    expect(runStatusGlyph({ status: "queued" })).toBe("⋯");
    expect(runStateNote({ status: "queued" })).toBe("Queued");
    const summary = summarizeRuns([
      { status: "winding-down" },
      { status: "queued" },
      { status: "queued" },
      { status: "timed-out" },
    ]);
    expect(summary).toEqual({ working: 1, queued: 2, failed: 1, settled: 0 });
    expect(summaryLine(summary)).toBe("1 running · 2 queued · 1 failed");
  });

  it("orders queued runs deeper-first then oldest-first per root", () => {
    const runs = [
      { id: "a", rootThreadId: "r1", control: "agent" as const, status: "queued" as const, depth: 1, queuedAt: 10, createdAt: 10 },
      { id: "b", rootThreadId: "r1", control: "agent" as const, status: "queued" as const, depth: 1, queuedAt: 20, createdAt: 20 },
      { id: "c", rootThreadId: "r1", control: "agent" as const, status: "queued" as const, depth: 2, queuedAt: 30, createdAt: 30 },
      { id: "d", rootThreadId: "r2", control: "agent" as const, status: "queued" as const, depth: 1, queuedAt: 5, createdAt: 5 },
    ];
    expect([...runs].filter(r => r.rootThreadId === "r1").sort(compareQueueOrder).map(r => r.id)).toEqual(["c", "a", "b"]);
    const positions = queuePositions(runs);
    expect(positions.get("c")).toBe(1);
    expect(positions.get("a")).toBe(2);
    expect(positions.get("b")).toBe(3);
    expect(positions.get("d")).toBe(1);
  });
});

describe("extractOneSentenceSummary", () => {
  it("keeps decimal numbers and versions inside a sentence", () => {
    expect(extractOneSentenceSummary("2.7h run timed out after completing 78 of 120 steps.")).toBe(
      "2.7h run timed out after completing 78 of 120 steps.",
    );
    expect(extractOneSentenceSummary("Upgraded to v1.4.2 successfully.")).toBe("Upgraded to v1.4.2 successfully.");
  });

  it("still returns the last sentence of a longer text", () => {
    expect(extractOneSentenceSummary("Read the files. Found 3.5 MB of logs! Now compressing them.")).toBe(
      "Now compressing them.",
    );
    expect(extractOneSentenceSummary("No terminator here")).toBe("No terminator here.");
  });

  it("takes the last sentence of markdown-wrapped output", () => {
    expect(extractOneSentenceSummary(":::reply\n# Done\nChecked **12** routes. Two remain.\n:::")).toBe("Two remain.");
    expect(extractOneSentenceSummary("   ", "Fallback.")).toBe("Fallback.");
  });
});

describe("tidySummary", () => {
  it("shows a model's reply whole instead of picking a sentence", () => {
    expect(tidySummary("2.7h run timed out after 78 of 120 steps.")).toBe("2.7h run timed out after 78 of 120 steps.");
    expect(tidySummary("Reviewed the routes. Two remain.")).toBe("Reviewed the routes. Two remain.");
    expect(tidySummary("x".repeat(300)).length).toBe(160);
    expect(tidySummary("", "Fallback.")).toBe("Fallback.");
  });
});
