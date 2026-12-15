import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";
import type {
  CleanupRunResult,
  CleanupStatus,
  ReviewWorktree,
} from "../contracts.js";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

interface TestSetupOptions {
  settings?: Record<string, string | number | boolean>;
  initialNow?: number;
  reviews?: ReviewWorktree[];
}

async function setupCleanup(options: TestSetupOptions = {}) {
  let currentNow = options.initialNow ?? 1_700_000_000_000;
  const reviews = new Map<string, ReviewWorktree>(
    (
      options.reviews ?? [
        {
          selector: "api#100",
          owner: "acme",
          repo: "api",
          prNumber: 100,
          path: "/code/Reviews/api/pr-100",
          branch: "feat/one",
          createdAtMs: currentNow - 2 * 86_400_000,
        },
        {
          selector: "front#200",
          owner: "acme",
          repo: "front",
          prNumber: 200,
          path: "/code/Reviews/front/pr-200",
          branch: "feat/two",
          createdAtMs: currentNow - 10 * 86_400_000,
        },
      ]
    ).map((r) => [r.path, r]),
  );

  const environments = new Map<
    string,
    { id: string; hostId: string; path: string | null; status: string }
  >([
    [
      "env-pr-100",
      {
        id: "env-pr-100",
        hostId: "h1",
        path: "/code/Reviews/api/pr-100",
        status: "ready",
      },
    ],
    [
      "env-pr-100-sub",
      {
        id: "env-pr-100-sub",
        hostId: "h1",
        path: "/code/Reviews/api/pr-100/packages/web",
        status: "ready",
      },
    ],
    [
      "env-other",
      {
        id: "env-other",
        hostId: "h1",
        path: "/code/home",
        status: "ready",
      },
    ],
  ]);

  let liveThreads: Array<{
    id: string;
    archivedAt: number | null;
    deletedAt: number | null;
    environmentPath: string | null;
    environmentHostId: string | null;
    workEnvironmentIds?: string[];
  }> = [];
  let projects: Array<{
    id: string;
    name: string;
    sources: Array<{ hostId: string; path: string }>;
  }> = [
    {
      id: "proj-1",
      name: "home",
      sources: [{ hostId: "h1", path: "/code/home" }],
    },
  ];
  let terminals: Array<{ cwd: string | null; status: string }> = [];
  let deleteFailure: Error | null = null;
  const deletedCalls: Array<{ path: string; dryRun?: boolean }> = [];

  const fake = createFakePluginHost({
    pluginId: "workforest",
    settings: options.settings,
    sdk: {
      hosts: {
        list: async () =>
          [
            {
              id: "h1",
              name: "Local",
              status: "connected",
              type: "persistent",
            },
          ] as never,
      },
      projects: {
        list: async () => projects as never,
      },
      threads: {
        list: async () => liveThreads as never,
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => {
          const env = environments.get(environmentId);
          if (!env) throw new Error("missing env");
          return env as never;
        },
      },
      terminals: {
        list: async () => terminals as never,
      },
    },
    experimental_callHostRpc: async ({ method, input }) => {
      if (method === "reviews") return [...reviews.values()];
      if (method === "deleteReview") {
        const { path, dryRun } = input as { path: string; dryRun?: boolean };
        deletedCalls.push({ path, dryRun });
        if (deleteFailure) throw deleteFailure;
        const matched = reviews.get(path);
        if (!matched) {
          return { status: "already-removed", selector: path, path };
        }
        if (!dryRun) reviews.delete(path);
        return {
          status: dryRun ? "dry-run" : "deleted",
          selector: matched.selector,
          path: matched.path,
        };
      }
      throw new Error(`Unexpected host RPC: ${method}`);
    },
  });

  plugin(fake.bb, { now: () => currentNow });
  disposers.push(() => fake.harness.lifecycle.dispose());

  async function flushEvents() {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  return {
    harness: fake.harness,
    reviews,
    environments,
    deletedCalls,
    setNow: (ts: number) => {
      currentNow = ts;
    },
    advanceMs: (ms: number) => {
      currentNow += ms;
    },
    setLiveThreads: (next: typeof liveThreads) => {
      liveThreads = next;
    },
    setProjects: (next: typeof projects) => {
      projects = next;
    },
    setTerminals: (next: typeof terminals) => {
      terminals = next;
    },
    setDeleteFailure: (err: Error | null) => {
      deleteFailure = err;
    },
    flushEvents,
  };
}

describe("review worktree cleanup", () => {
  it("enqueues on archive, honors grace period, deletes when due, and records history", async () => {
    const ctx = await setupCleanup({ settings: { archiveGraceMinutes: 15 } });
    const archivedAt = 1_700_000_000_000;

    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-review",
        environmentId: "env-pr-100",
        archivedAt,
      }),
    });
    await ctx.flushEvents();

    const beforeDue = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(beforeDue.queue).toHaveLength(1);
    expect(beforeDue.queue[0]).toMatchObject({
      selector: "api#100",
      path: "/code/Reviews/api/pr-100",
      dueAt: archivedAt + 15 * 60_000,
    });

    // Before grace period elapses -> nothing deleted.
    ctx.advanceMs(10 * 60_000);
    await ctx.harness.behavior.runSchedule("review-cleanup-queue");
    expect(ctx.deletedCalls).toHaveLength(0);

    // After grace period -> scheduled worker deletes and records history.
    ctx.advanceMs(6 * 60_000);
    await ctx.harness.behavior.runSchedule("review-cleanup-queue");
    expect(ctx.deletedCalls).toEqual([
      { path: "/code/Reviews/api/pr-100", dryRun: undefined },
    ]);
    expect(ctx.reviews.has("/code/Reviews/api/pr-100")).toBe(false);

    const after = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(after.queue).toEqual([]);
    expect(after.history[0]).toMatchObject({
      selector: "api#100",
      outcome: "deleted",
      detail: "thread.archived",
    });
  });

  it("tracks review worktrees across directory switches before archiving", async () => {
    const ctx = await setupCleanup({ settings: { archiveGraceMinutes: 0 } });

    // Thread starts active in a subdirectory of pr-100.
    await ctx.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "t-multi",
        environmentId: "env-pr-100-sub",
        archivedAt: null,
      }),
    });
    await ctx.flushEvents();

    // Thread switches away to /code/home, then archives there.
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-multi",
        environmentId: "env-other",
        archivedAt: 1_700_000_000_000,
      }),
    });
    await ctx.flushEvents();

    const run = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
    })) as CleanupRunResult;
    expect(run.deleted).toHaveLength(1);
    expect(run.deleted[0]!.selector).toBe("api#100");
  });

  it("cancels queued cleanup on thread.unarchived", async () => {
    const ctx = await setupCleanup({ settings: { archiveGraceMinutes: 0 } });

    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-undo",
        environmentId: "env-pr-100",
        archivedAt: 1_700_000_000_000,
      }),
    });
    await ctx.flushEvents();

    await ctx.harness.behavior.emitThreadEvent("thread.unarchived", {
      thread: makeThreadResponse({
        id: "t-undo",
        environmentId: "env-pr-100",
        archivedAt: null,
      }),
    });
    await ctx.flushEvents();

    const status = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(status.queue).toEqual([]);
    const run = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
    })) as CleanupRunResult;
    expect(run.deleted).toEqual([]);
  });

  it("skips review worktrees still used by another live thread, BB project source, or open terminal", async () => {
    const ctx = await setupCleanup({ settings: { archiveGraceMinutes: 0 } });

    // Case 1: Live thread in a subdirectory of pr-100 protects pr-100.
    ctx.setLiveThreads([
      {
        id: "t-still-open",
        archivedAt: null,
        deletedAt: null,
        environmentPath: "/code/Reviews/api/pr-100/packages/api",
        environmentHostId: "h1",
      },
    ]);
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-archived",
        environmentId: "env-pr-100",
        archivedAt: 1_700_000_000_000,
      }),
    });
    await ctx.flushEvents();

    const r1 = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
    })) as CleanupRunResult;
    expect(r1.deleted).toEqual([]);
    expect(r1.skippedInUse).toEqual([
      { selector: "api#100", path: "/code/Reviews/api/pr-100" },
    ]);
    expect(ctx.reviews.has("/code/Reviews/api/pr-100")).toBe(true);

    // Case 2: Open BB terminal protects pr-200 even during --all-unused sweep.
    ctx.setLiveThreads([]);
    ctx.setTerminals([
      { cwd: "/code/Reviews/front/pr-200/apps/web", status: "running" },
    ]);
    // Case 3: Registered BB project source protects pr-100.
    ctx.setProjects([
      {
        id: "proj-review",
        name: "api pr-100",
        sources: [{ hostId: "h1", path: "/code/Reviews/api/pr-100" }],
      },
    ]);
    const r2 = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      allUnused: true,
    })) as CleanupRunResult;
    expect(r2.deleted).toEqual([]);
    expect(r2.skippedInUse).toHaveLength(2);
    expect(ctx.deletedCalls).toHaveLength(0);
  });

  it("fails closed when listing live threads throws", async () => {
    const ctx = await setupCleanup({ settings: { archiveGraceMinutes: 0 } });
    ctx.harness.sdk.stub("threads.list", async () => {
      throw new Error("server unavailable");
    });
    await expect(
      ctx.harness.behavior.callRpc("runCleanup", {
        hostId: "h1",
        allUnused: true,
      }),
    ).rejects.toThrow("server unavailable");
    expect(ctx.deletedCalls).toHaveLength(0);
  });

  it("backs off queued items on transient host errors and retries later", async () => {
    const ctx = await setupCleanup({ settings: { archiveGraceMinutes: 0 } });
    ctx.setDeleteFailure(
      new Error("Another Workforest operation is running on this machine."),
    );

    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-busy",
        environmentId: "env-pr-100",
        archivedAt: 1_700_000_000_000,
      }),
    });
    await ctx.flushEvents();

    const first = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
    })) as CleanupRunResult;
    expect(first.errors).toHaveLength(1);
    const queued = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(queued.queue[0]).toMatchObject({
      attempts: 1,
      dueAt: 1_700_000_000_000 + 5 * 60_000,
    });

    // Clear error and advance past 5-minute backoff -> succeeds.
    ctx.setDeleteFailure(null);
    ctx.advanceMs(5 * 60_000);
    const retry = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
    })) as CleanupRunResult;
    expect(retry.deleted).toHaveLength(1);
    expect(retry.errors).toEqual([]);
  });

  it("respects reviewOrphanMinAgeDays and reviewOrphanSweepMode during orphan sweep", async () => {
    const ctx = await setupCleanup({
      settings: {
        reviewOrphanSweepMode: "preview",
        reviewOrphanMinAgeDays: 7,
      },
    });

    // Scheduled orphan sweep is a no-op while mode is "preview".
    await ctx.harness.behavior.runSchedule("review-orphan-sweep");
    expect(ctx.deletedCalls).toHaveLength(0);

    // pr-100 is 2 days old (< 7d); pr-200 is 10 days old (>= 7d).
    const preview = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      dryRun: true,
      includeOrphans: true,
    })) as CleanupRunResult;
    expect(preview.dryRun).toBe(true);
    expect(preview.deleted).toEqual([
      {
        selector: "front#200",
        path: "/code/Reviews/front/pr-200",
        source: "orphan-sweep",
      },
    ]);
    expect(ctx.reviews.has("/code/Reviews/front/pr-200")).toBe(true);

    // Switching mode to "auto" lets the scheduled orphan sweep delete only aged unreferenced reviews.
    await ctx.harness.behavior.setSettings({ reviewOrphanSweepMode: "auto" });
    await ctx.harness.behavior.runSchedule("review-orphan-sweep");
    expect(ctx.reviews.has("/code/Reviews/front/pr-200")).toBe(false);
    expect(ctx.reviews.has("/code/Reviews/api/pr-100")).toBe(true);
  });

  it("respects autoCleanupReviewsOnArchive = false and exposes CLI status/run", async () => {
    const ctx = await setupCleanup({
      settings: { autoCleanupReviewsOnArchive: false },
    });

    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-disabled",
        environmentId: "env-pr-100",
        archivedAt: 1_700_000_000_000,
      }),
    });
    await ctx.flushEvents();

    const cliStatus = await ctx.harness.behavior.runCli([
      "cleanup",
      "status",
      "h1",
    ]);
    expect(cliStatus.exitCode).toBe(0);
    const parsed = JSON.parse(cliStatus.stdout) as CleanupStatus;
    expect(parsed.queue).toEqual([]);
    expect(parsed.reviews).toHaveLength(2);

    const cliDryRun = await ctx.harness.behavior.runCli([
      "cleanup",
      "run",
      "h1",
      "--dry-run",
      "--all-unused",
    ]);
    expect(cliDryRun.exitCode).toBe(0);
    const runParsed = JSON.parse(cliDryRun.stdout) as CleanupRunResult;
    expect(runParsed.dryRun).toBe(true);
    expect(runParsed.deleted).toHaveLength(2);
  });
});
