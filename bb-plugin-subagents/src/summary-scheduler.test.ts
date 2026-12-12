import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Run } from "./contracts.ts";
import { SummaryScheduler } from "./summary-scheduler.ts";

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "run-1",
    ownerThreadId: "origin",
    rootThreadId: "origin",
    threadId: "worker-1",
    title: "Review code",
    task: "Audit endpoints.",
    depth: 1,
    providerId: "pi",
    model: "claude-opus-4-6",
    requestedModel: null,
    reasoningLevel: "high",
    executionNotes: [],
    statusSummary: "Audit endpoints.",
    summaryUpdatedAt: 1,
    summaryFingerprint: null,
    lifecycleRevision: 0,
    createdAt: 1,
    queuedAt: null,
    queueSeq: null,
    admittedAt: 1,
    settledAt: null,
    deadline: null,
    timeoutMs: null,
    graceDeadline: null,
    notices: [],
    resumeCount: 0,
    status: "running",
    control: "agent",
    output: "",
    error: null,
    notifications: [],
    cleanupPending: false,
    batchId: null,
    batchIndex: null,
    workspace: {
      mode: "shared",
      requestedPath: null,
      baseBranch: null,
      hostId: null,
      environmentId: null,
      path: null,
      branchName: null,
      releasedAt: null,
      releasePending: false,
      retentionDeferredAt: null,
    },
    launch: null,
    pendingResume: null,
    settling: null,
    awaitingDispatch: null,
    awaitingDispatchKind: null,
    spawnAttempts: 0,
    sinceSeq: 0,
    outputCheck: null,
    outputWarning: null,
    continuation: null,
    restatementRequested: false,
    ...overrides,
  };
}

describe("SummaryScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("summarizes the first activity on the next tick, throttles bursts, and runs a trailing catch-up", async () => {
    let run = makeRun();
    let currentOutput = "Step 1 checked.";
    const summarized: string[] = [];
    const committed: string[] = [];

    const scheduler = new SummaryScheduler({
      minIntervalMs: 10_000,
      now: () => Date.now(),
      current: () => run,
      readOutput: async () => currentOutput,
      summarize: async (_r, excerpt) => {
        summarized.push(excerpt);
        return `Summary: ${excerpt}`;
      },
      commit: async (_id, _basis, full, summary) => {
        run = { ...run, output: full, statusSummary: summary };
        committed.push(summary);
        return true;
      },
      warn: () => {},
    });

    scheduler.request("run-1", "worker-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(summarized).toEqual(["Step 1 checked."]);

    currentOutput = "Step 2 checked.";
    scheduler.request("run-1", "worker-1");
    currentOutput = "Step 3 checked.";
    scheduler.request("run-1", "worker-1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(summarized).toEqual(["Step 1 checked."]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(summarized).toEqual(["Step 1 checked.", "Step 3 checked."]);
    expect(committed).toEqual(["Summary: Step 1 checked.", "Summary: Step 3 checked."]);

    await scheduler.dispose();
  });

  it("runs only one job at a time and reschedules when activity arrives mid-flight", async () => {
    let run = makeRun();
    let currentOutput = "First output";
    let releaseFirst!: () => void;
    const calls: string[] = [];

    const scheduler = new SummaryScheduler({
      minIntervalMs: 10_000,
      now: () => Date.now(),
      current: () => run,
      readOutput: async () => currentOutput,
      summarize: async (_r, excerpt) => {
        calls.push(excerpt);
        if (calls.length === 1) {
          await new Promise<void>(resolve => {
            releaseFirst = resolve;
          });
        }
        return `Summary: ${excerpt}`;
      },
      commit: async (_id, _basis, full, summary) => {
        run = { ...run, output: full, statusSummary: summary };
        return true;
      },
      warn: () => {},
    });

    scheduler.request("run-1", "worker-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["First output"]);

    currentOutput = "Second output";
    scheduler.request("run-1", "worker-1");
    releaseFirst();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["First output"]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toEqual(["First output", "Second output"]);
    await scheduler.dispose();
  });

  it("detects tail changes past OUTPUT_LIMIT, retries stale commits, and falls back on summarizer errors", async () => {
    const prefix = "a".repeat(35_000);
    let run = makeRun();
    let currentOutput = `${prefix}tail-1`;
    let rejectCommitOnce = true;
    let throwSummarizeOnce = true;
    const commits: string[] = [];
    const warnings: string[] = [];

    const scheduler = new SummaryScheduler({
      minIntervalMs: 1_000,
      now: () => Date.now(),
      current: () => run,
      readOutput: async () => currentOutput,
      summarize: async (_r, excerpt) => {
        if (throwSummarizeOnce) {
          throwSummarizeOnce = false;
          throw new Error("gateway down");
        }
        return `OK: ${excerpt.slice(-6)}`;
      },
      commit: async (_id, _basis, _full, summary) => {
        if (rejectCommitOnce) {
          rejectCommitOnce = false;
          return false;
        }
        commits.push(summary);
        return true;
      },
      warn: m => warnings.push(m),
    });

    scheduler.request("run-1", "worker-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(warnings.some(w => w.includes("gateway down"))).toBe(true);
    expect(commits).toEqual([]);

    // Stale commit triggers a retry after minIntervalMs
    await vi.advanceTimersByTimeAsync(1_000);
    expect(commits).toEqual(["OK: tail-1"]);

    // Changing only characters past 32,000 still triggers a new summary
    currentOutput = `${prefix}tail-2`;
    scheduler.request("run-1", "worker-1");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(commits).toEqual(["OK: tail-1", "OK: tail-2"]);

    // Unchanged output skips the LLM and records unchangedAt
    scheduler.request("run-1", "worker-1");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(commits).toEqual(["OK: tail-1", "OK: tail-2"]);
    expect(scheduler.unchangedAt("run-1")).toBeGreaterThan(0);

    await scheduler.dispose();
  });

  it("cancels pending timers on forget and dispose", async () => {
    const run = makeRun();
    let calls = 0;
    const scheduler = new SummaryScheduler({
      minIntervalMs: 10_000,
      now: () => Date.now(),
      current: () => run,
      readOutput: async () => {
        calls++;
        return `out-${calls}`;
      },
      summarize: async (_r, excerpt) => excerpt,
      commit: async () => true,
      warn: () => {},
    });

    scheduler.request("run-1", "worker-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    scheduler.request("run-1", "worker-1");
    scheduler.forget("run-1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toBe(1);

    scheduler.request("run-1", "worker-1");
    await scheduler.dispose();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toBe(1);
  });

  it("treats over-limit output with no persisted fingerprint as changed after reload and respects persisted fingerprint", async () => {
    const prefix = "a".repeat(33_000);
    let run = makeRun({ output: prefix.slice(0, 32_000), summaryFingerprint: null });
    const summarized: string[] = [];

    const scheduler = new SummaryScheduler({
      minIntervalMs: 1_000,
      now: () => Date.now(),
      current: () => run,
      readOutput: async () => `${prefix}NEW-TAIL`,
      summarize: async (_r, excerpt) => {
        summarized.push(excerpt.slice(-8));
        return `Tail: ${excerpt.slice(-8)}`;
      },
      commit: async (_id, _basis, _full, summary, fingerprint) => {
        run = { ...run, statusSummary: summary, summaryFingerprint: fingerprint };
        return true;
      },
      warn: () => {},
    });

    scheduler.request("run-1", "worker-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(summarized).toEqual(["NEW-TAIL"]);
    expect(run.summaryFingerprint).toContain("NEW-TAIL");
    await scheduler.dispose();

    // New scheduler (simulating reload) with the persisted fingerprint sees unchanged output
    const reloaded = new SummaryScheduler({
      minIntervalMs: 1_000,
      now: () => Date.now(),
      current: () => run,
      readOutput: async () => `${prefix}NEW-TAIL`,
      summarize: async (_r, excerpt) => {
        summarized.push(excerpt.slice(-8));
        return excerpt;
      },
      commit: async () => true,
      warn: () => {},
    });
    reloaded.request("run-1", "worker-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(summarized).toEqual(["NEW-TAIL"]);
    await reloaded.dispose();
  });
});
