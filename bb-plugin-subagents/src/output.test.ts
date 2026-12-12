import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  allocateBatchShares,
  BATCH_OUTPUT_LIMIT,
  batchEnvelope,
  boundOutput,
  classifyMessage,
  completionEnvelope,
  OUTPUT_LIMIT,
  selectFinalOnly,
  selectOutput,
} from "./output.ts";
import { makeRun } from "./run-fixture.ts";
import type { TurnFacts, TurnWindow } from "./transcript.ts";

function makeTurn(turnId: string, items: TurnFacts["items"], startedSeq = 1): TurnFacts {
  const maxSeq = items.reduce((max, item) => Math.max(max, item.seq), startedSeq);
  return { turnId, startedSeq, maxSeq, completion: "completed", items, operations: [] };
}

describe("classifyMessage", () => {
  const englishTask = "Review the sidebar architecture and tests in src/app/sidebar and report findings.";

  it("classifies empty and whitespace-only replies as empty", () => {
    expect(classifyMessage("", englishTask)).toBe("empty");
    expect(classifyMessage("   \n\t  ", englishTask)).toBe("empty");
  });

  it("classifies observed stub pointers as stub", () => {
    expect(classifyMessage("Review delivered above. No files were modified.", englishTask)).toBe("stub");
    expect(classifyMessage("Review complete — findings are in the reply block above.", englishTask)).toBe("stub");
    expect(classifyMessage("The review is above the recap card. Read-only analysis only.", englishTask)).toBe("stub");
    expect(classifyMessage("See my previous reply for the full list.", englishTask)).toBe("stub");
    expect(classifyMessage("All findings were already delivered.", englishTask)).toBe("stub");
  });

  it("classifies garbled tokens and cross-script stop artifacts as garbled", () => {
    expect(classifyMessage("揿", englishTask)).toBe("garbled");
    expect(classifyMessage("的模型输出结束。", englishTask)).toBe("garbled");
    expect(classifyMessage("<|im_end|>", englishTask)).toBe("garbled");
    expect(classifyMessage("…", englishTask)).toBe("garbled");
    expect(classifyMessage("ok\uFFFD", englishTask)).toBe("garbled");
  });

  it("keeps legitimate short English replies, translation tasks, and non-report phrases as ok", () => {
    expect(classifyMessage("Coverage is above 90%.", englishTask)).toBe("ok");
    expect(classifyMessage("Done.", englishTask)).toBe("ok");
    expect(classifyMessage("The retry was already sent.", englishTask)).toBe("ok");
    expect(classifyMessage("東京", "Translate Tokyo to Japanese", "Translate Tokyo to Japanese")).toBe("ok");
    expect(classifyMessage("已完成所有路由的安全审查。", "请审查所有路由的权限检查并给出中文结论。")).toBe("ok");
  });
});

describe("selectOutput", () => {
  const task = "Review src/app/sidebar and write a thorough clean-room report.";
  const report = `${"Detailed finding about sidebar layout and state synchronization. ".repeat(30)}\n:::`;

  it("returns the final message directly when ok", () => {
    const window: TurnWindow = {
      turns: [makeTurn("t1", [{ seq: 2, kind: "message", text: "All checks passed with zero issues." }])],
      exhaustive: true,
    };
    expect(selectOutput(window, task)).toMatchObject({
      source: "final",
      final: "ok",
      text: "All checks passed with zero issues.",
      warning: null,
    });
  });

  it("recovers an earlier substantive message when the final message is a stub without warning", () => {
    const window: TurnWindow = {
      turns: [
        makeTurn("t1", [
          { seq: 2, kind: "message", text: report },
          { seq: 3, kind: "tool", name: "WorkstreamsRecap" },
          { seq: 4, kind: "message", text: "Review delivered above. No files were modified." },
        ]),
      ],
      exhaustive: true,
    };
    expect(selectOutput(window, task)).toMatchObject({
      source: "recovered",
      final: "stub",
      text: report,
      verdictText: report,
      warning: null,
    });
  });

  it("recovers an earlier substantive message with a warning when the final is garbled or empty", () => {
    const garbledWindow: TurnWindow = {
      turns: [
        makeTurn("t1", [
          { seq: 2, kind: "message", text: report },
          { seq: 3, kind: "tool", name: "WorkstreamsRecap" },
          { seq: 4, kind: "message", text: "揿" },
        ]),
      ],
      exhaustive: true,
    };
    const garbled = selectOutput(garbledWindow, task);
    expect(garbled).toMatchObject({ source: "recovered", final: "garbled", text: report });
    expect(garbled.warning).toContain('"揿"');

    const emptyWindow: TurnWindow = {
      turns: [
        makeTurn("t1", [
          { seq: 2, kind: "message", text: report },
          { seq: 3, kind: "tool", name: "cleanup" },
        ]),
      ],
      exhaustive: true,
    };
    // Turn ended on a tool call, so final message is `report` itself (wait: last message item IS `report`!).
    expect(selectOutput(emptyWindow, task)).toMatchObject({ source: "final", text: report, warning: null });

    const explicitEmptyWindow: TurnWindow = {
      turns: [
        makeTurn("t1", [
          { seq: 2, kind: "message", text: report },
          { seq: 3, kind: "tool", name: "WorkstreamsRecap" },
          { seq: 4, kind: "message", text: "   " },
        ]),
      ],
      exhaustive: true,
    };
    const empty = selectOutput(explicitEmptyWindow, task);
    expect(empty).toMatchObject({ source: "recovered", final: "empty", text: report });
    expect(empty.warning).toContain("empty");
  });

  it("recovers from an earlier turn in the window but keeps verdictText on the latest turn", () => {
    const window: TurnWindow = {
      turns: [
        makeTurn("t2", [{ seq: 10, kind: "message", text: "揿" }]),
        makeTurn("t1", [{ seq: 2, kind: "message", text: `COMPLETE\n${report}` }]),
      ],
      exhaustive: true,
    };
    const selected = selectOutput(window, task);
    expect(selected.source).toBe("recovered");
    expect(selected.fromLatestTurn).toBe(false);
    expect(selected.text).toContain("COMPLETE");
    expect(selected.verdictText).toBe("揿");
  });

  it("applies the combined structural guard only when a structured report precedes trailing tools and a short closing note, keeping verdictText on the final reply", () => {
    const longReport = `# CSRF audit\n\n${"- Finding details covering CSRF validation across endpoints.\n".repeat(35)}`;
    const shortNote = "No files were modified during this audit.";
    const combined = selectOutput(
      {
        turns: [
          makeTurn("t1", [
            { seq: 2, kind: "message", text: longReport },
            { seq: 3, kind: "tool", name: "WorkstreamsRecap" },
            { seq: 4, kind: "message", text: shortNote },
          ]),
        ],
        exhaustive: true,
      },
      task,
    );
    expect(combined.source).toBe("combined");
    expect(combined.text).toBe(`${longReport}\n\n${shortNote}`);
    expect(combined.verdictText).toBe(shortNote);

    // Explicit wind-down verdict in the final reply is never overridden by an earlier pre-tool message
    const completePre = `COMPLETE\n# Draft\n${"- Detail line.\n".repeat(130)}`;
    const incompleteFinal = selectOutput(
      {
        turns: [
          makeTurn("t1", [
            { seq: 2, kind: "message", text: completePre },
            { seq: 3, kind: "tool", name: "bash" },
            { seq: 4, kind: "message", text: "INCOMPLETE\nTwo tests still fail." },
          ]),
        ],
        exhaustive: true,
      },
      task,
    );
    expect(incompleteFinal.source).toBe("final");
    expect(incompleteFinal.verdictText).toBe("INCOMPLETE\nTwo tests still fail.");

    const completeFinal = selectOutput(
      {
        turns: [
          makeTurn("t1", [
            { seq: 2, kind: "message", text: longReport },
            { seq: 3, kind: "tool", name: "bash" },
            { seq: 4, kind: "message", text: "COMPLETE\nAll checks finished." },
          ]),
        ],
        exhaustive: true,
      },
      task,
    );
    expect(completeFinal.source).toBe("final");
    expect(completeFinal.verdictText).toBe("COMPLETE\nAll checks finished.");

    const planning = "I will read the sidebar files and run tests first.";
    const notCombined = selectOutput(
      {
        turns: [
          makeTurn("t1", [
            { seq: 2, kind: "message", text: planning },
            { seq: 3, kind: "tool", name: "bash" },
            { seq: 4, kind: "message", text: "All tests pass." },
          ]),
        ],
        exhaustive: true,
      },
      task,
    );
    expect(notCombined.source).toBe("final");
    expect(notCombined.text).toBe("All tests pass.");
  });

  it("returns source none with a clear warning when no recoverable report exists", () => {
    const none = selectOutput(
      {
        turns: [makeTurn("t1", [{ seq: 2, kind: "message", text: "的模型输出结束。" }])],
        exhaustive: true,
      },
      task,
    );
    expect(none.source).toBe("none");
    expect(none.final).toBe("garbled");
    expect(none.warning).toContain("garbled reply");
    expect(selectFinalOnly("", task).warning).toContain("empty reply");
  });
});

describe("boundOutput and completionEnvelope", () => {
  it("preserves head, tail, closing fence, and omission marker above OUTPUT_LIMIT", () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `Line ${i}: ${"x".repeat(35)}`);
    const full = `:::reply\n${lines.join("\n")}\n:::`;
    expect(full.length).toBeGreaterThan(OUTPUT_LIMIT);
    const bounded = boundOutput(full);
    expect(bounded.truncated).toBe(true);
    expect(bounded.originalLength).toBe(full.length);
    expect(bounded.text.length).toBeLessThanOrEqual(OUTPUT_LIMIT);
    expect(bounded.text.startsWith(":::reply\nLine 0:")).toBe(true);
    expect(bounded.text.endsWith(":::")).toBe(true);
    expect(bounded.text).toContain("characters omitted; the full report is in the worker transcript linked below");
  });

  it("enforces small limits, no-newline text, and closes unclosed code fences before the omission marker", () => {
    const tiny = boundOutput("x".repeat(1000), 20);
    expect(tiny.truncated).toBe(true);
    expect(tiny.text.length).toBeLessThanOrEqual(20);

    const zero = boundOutput("hello", 0);
    expect(zero).toEqual({ text: "", originalLength: 5, truncated: true });

    const fenced = `# Report\n\`\`\`ts\n${"const x = 1;\n".repeat(3000)}\`\`\`\nDone.`;
    const bounded = boundOutput(fenced);
    expect(bounded.truncated).toBe(true);
    expect(bounded.text.length).toBeLessThanOrEqual(OUTPUT_LIMIT);
    const beforeMarker = bounded.text.split("[… ")[0]!;
    const fenceLines = beforeMarker.split("\n").filter(line => /^```/.test(line.trim()));
    expect(fenceLines.length % 2).toBe(0);
  });

  it("keeps Workstreams envelope parsing exact for all four terminal statuses", () => {
    const headerRe = /^Subagent ("(?:[^"\\]|\\.)*") \(([0-9a-f-]{36})\) (completed|failed|killed|timed-out)\./;
    const footerRe = /\nFull transcript: @thread:(thr_[a-z0-9]+)$/;
    for (const status of ["completed", "failed", "killed", "timed-out"] as const) {
      const run = {
        id: "14403e24-4f00-4c52-bb19-2f23e98aa6a4",
        title: "Review sidebar",
        status,
        error: status === "completed" ? null : "First line\nSecond line",
        output: ":::reply\nAll good.\n:::",
        outputWarning:
          status === "completed"
            ? 'The worker\'s final message was garbled ("揿"); delivered its last substantive message instead.'
            : null,
        threadId: "thr_abc123",
      };
      const envelope = completionEnvelope(run);
      const headerMatch = headerRe.exec(envelope);
      const footerMatch = footerRe.exec(envelope.trimEnd());
      expect(headerMatch, `header for ${status}`).toBeTruthy();
      expect(footerMatch, `footer for ${status}`).toBeTruthy();
      const firstNewline = envelope.indexOf("\n", headerMatch![0].length);
      const parsedOutput = envelope.slice(firstNewline + 1, footerMatch!.index);
      expect(parsedOutput).toBe(run.output);
      if (status !== "completed") {
        expect(envelope.slice(headerMatch![0].length, firstNewline)).toContain("subagent_resume");
      }
    }
  });

  it("places workspace notes on the header line so run.output === envelope.output stays exact", () => {
    const run = makeRun({
      id: "14403e24-4f00-4c52-bb19-2f23e98aa6a4",
      title: "Worktree audit",
      status: "completed",
      threadId: "thr_wt123",
      output: "All checks passed.",
      workspace: {
        mode: "worktree",
        requestedPath: null,
        baseBranch: "main",
        hostId: "host-1",
        environmentId: "env-wt",
        path: "/tmp/wt-1",
        branchName: "bb/wt-1",
        releasedAt: null,
        releasePending: false,
        retentionDeferredAt: null,
      },
    });
    const envelope = completionEnvelope(run, { retentionHours: 24 });
    const firstNewline = envelope.indexOf("\n");
    const header = envelope.slice(0, firstNewline);
    expect(header).toContain("Workspace: worktree /tmp/wt-1 (branch bb/wt-1 from main)");
    const footer = /\nFull transcript: @thread:(thr_[a-z0-9]+)$/.exec(envelope);
    expect(footer).toBeTruthy();
    expect(envelope.slice(firstNewline + 1, footer!.index)).toBe(run.output);
  });

  it("water-fills batch shares and produces a SHA-256 verified batch envelope matching Workstreams' parser", () => {
    const shares = allocateBatchShares([500, 30_000, 30_000, 30_000, 30_000], 96_000);
    expect(shares[0]).toBe(500);
    expect(shares.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(96_000);
    expect(shares[1]).toBeGreaterThan(20_000);

    const nineHuge = allocateBatchShares(Array(9).fill(32_000), BATCH_OUTPUT_LIMIT);
    expect(nineHuge.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(BATCH_OUTPUT_LIMIT);

    const batchId = "0b9c1111-2222-3333-4444-555566667777";
    const members = [
      makeRun({
        id: "1a2b1111-2222-3333-4444-555566667777",
        title: "Security",
        status: "completed",
        threadId: "thr_sec",
        output: "No vulnerabilities found.",
      }),
      makeRun({
        id: "3c4d1111-2222-3333-4444-555566667777",
        title: "Perf",
        status: "failed",
        threadId: null,
        error: "Spawn failed.",
        output: "",
      }),
      makeRun({
        id: "5e6f1111-2222-3333-4444-555566667777",
        title: "API",
        status: "running",
        control: "user",
        threadId: "thr_api",
        output: "",
      }),
    ];
    const { text, digest } = batchEnvelope({ id: batchId, title: 'PR "review" panel' }, members);
    expect(digest).toBe(createHash("sha256").update(text).digest("hex"));
    expect(text).toContain(`Subagent batch "PR \\"review\\" panel" (${batchId}) settled: 1 completed, 1 failed, 1 detached.`);
    expect(text).toContain(`[subagent batch ${batchId} member 1/3]`);
    expect(text).toContain(`[subagent batch ${batchId} member 2/3]`);
    expect(text).toContain("Full transcript: none");
    expect(text).toContain(`[subagent batch ${batchId} member 3/3]`);
    expect(text).toContain(") detached.");
  });
});
