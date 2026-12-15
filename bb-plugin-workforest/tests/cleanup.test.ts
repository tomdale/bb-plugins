import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";
import type {
  CleanupRunResult,
  CleanupStatus,
  DeleteEntryResult,
  Entry,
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
  entries?: Entry[];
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

  const entries = new Map<string, Entry>(
    (options.entries ?? []).map((entry) => [entry.path, entry]),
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
      "env-wt-fix",
      {
        id: "env-wt-fix",
        hostId: "h1",
        path: "/code/Repos/api/fix-auth",
        status: "ready",
      },
    ],
    [
      "env-wt-fix-sub",
      {
        id: "env-wt-fix-sub",
        hostId: "h1",
        path: "/code/Repos/api/fix-auth/services/auth",
        status: "ready",
      },
    ],
    [
      "env-wt-fix-task",
      {
        id: "env-wt-fix-task",
        hostId: "h1",
        path: "/code/Repos/api/_tasks/fix-auth/subtask",
        status: "ready",
      },
    ],
    [
      "env-wt-main",
      {
        id: "env-wt-main",
        hostId: "h1",
        path: "/code/Repos/api/main",
        status: "ready",
      },
    ],
    [
      "env-ws-combo",
      {
        id: "env-ws-combo",
        hostId: "h1",
        path: "/code/Workspaces/stack/combo/front",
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
  let entryDeleteOutcome:
    | ((input: {
        selector: string;
        path: string;
        dryRun?: boolean;
      }) => DeleteEntryResult | null)
    | null = null;
  const deletedCalls: Array<{ path: string; dryRun?: boolean }> = [];
  const deletedEntryCalls: Array<{
    selector: string;
    path: string;
    dryRun?: boolean;
  }> = [];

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
      if (method === "inventory") {
        const list = [...entries.values()];
        return {
          repositories: list.filter((e) => e.type === "worktree"),
          workspaces: list.filter((e) => e.type !== "worktree"),
        };
      }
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
      if (method === "deleteEntry") {
        const req = input as {
          selector: string;
          path: string;
          dryRun?: boolean;
        };
        deletedEntryCalls.push(req);
        if (deleteFailure) throw deleteFailure;
        const custom = entryDeleteOutcome?.(req);
        if (custom) {
          if (custom.status === "deleted" && !req.dryRun) {
            entries.delete(req.path);
          }
          return custom;
        }
        const matched = entries.get(req.path);
        if (!matched) {
          return {
            status: "already-removed",
            selector: req.selector,
            path: req.path,
            blockers: [],
          };
        }
        if (!req.dryRun) entries.delete(req.path);
        return {
          status: req.dryRun ? "dry-run" : "deleted",
          selector: matched.selector,
          path: matched.path,
          blockers: [],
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
    entries,
    environments,
    deletedCalls,
    deletedEntryCalls,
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
    setEntryDeleteOutcome: (fn: typeof entryDeleteOutcome) => {
      entryDeleteOutcome = fn;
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
      kind: "review",
      selector: "api#100",
      path: "/code/Reviews/api/pr-100",
      dueAt: archivedAt + 15 * 60_000,
    });

    // Before grace period elapses -> nothing deleted.
    ctx.advanceMs(10 * 60_000);
    await ctx.harness.behavior.runSchedule("cleanup-queue");
    expect(ctx.deletedCalls).toHaveLength(0);

    // After grace period -> scheduled worker deletes and records history.
    ctx.advanceMs(6 * 60_000);
    await ctx.harness.behavior.runSchedule("cleanup-queue");
    expect(ctx.deletedCalls).toEqual([
      { path: "/code/Reviews/api/pr-100", dryRun: undefined },
    ]);
    expect(ctx.reviews.has("/code/Reviews/api/pr-100")).toBe(false);

    const after = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(after.queue).toEqual([]);
    expect(after.history[0]).toMatchObject({
      kind: "review",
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
      { kind: "review", selector: "api#100", path: "/code/Reviews/api/pr-100" },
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
    await ctx.harness.behavior.runSchedule("cleanup-orphan-sweep");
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
        kind: "review",
        selector: "front#200",
        path: "/code/Reviews/front/pr-200",
        source: "orphan-sweep",
      },
    ]);
    expect(ctx.reviews.has("/code/Reviews/front/pr-200")).toBe(true);

    // Switching mode to "auto" lets the scheduled orphan sweep delete only aged unreferenced reviews.
    await ctx.harness.behavior.setSettings({ reviewOrphanSweepMode: "auto" });
    await ctx.harness.behavior.runSchedule("cleanup-orphan-sweep");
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

describe("top-level worktree and workspace cleanup", () => {
  const baseNow = 1_700_000_000_000;
  const sampleEntries = (): Entry[] => [
    {
      selector: "api/main",
      type: "worktree",
      groupName: "api",
      changeName: "main",
      path: "/code/Repos/api/main",
      state: "ready",
      repository: "api",
      modifiedAtMs: baseNow - 30 * 86_400_000,
    },
    {
      selector: "api/fix-auth",
      type: "worktree",
      groupName: "api",
      changeName: "fix-auth",
      path: "/code/Repos/api/fix-auth",
      state: "ready",
      repository: "api",
      modifiedAtMs: baseNow - 2 * 86_400_000,
    },
    {
      selector: "api/old-stale",
      type: "worktree",
      groupName: "api",
      changeName: "old-stale",
      path: "/code/Repos/api/old-stale",
      state: "stale",
      repository: "api",
      modifiedAtMs: baseNow - 20 * 86_400_000,
    },
    {
      selector: "stack/combo",
      type: "template-workspace",
      groupName: "stack",
      changeName: "combo",
      path: "/code/Workspaces/stack/combo",
      state: "ready",
      repos: ["api", "front"],
      modifiedAtMs: baseNow - 12 * 86_400_000,
    },
  ];

  it("tracks worktrees and workspaces across directory switches, ignores canonical main, and cleans up after grace window", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 15 },
      reviews: [],
      entries: sampleEntries(),
    });

    // Thread visits canonical main (must be ignored), a worktree subdir, and a workspace repo subdir, then switches away.
    for (const envId of ["env-wt-main", "env-wt-fix-sub", "env-ws-combo"]) {
      await ctx.harness.behavior.emitThreadEvent("thread.active", {
        thread: makeThreadResponse({
          id: "t-work",
          environmentId: envId,
          archivedAt: null,
        }),
      });
      await ctx.flushEvents();
    }

    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-work",
        environmentId: "env-other",
        archivedAt: baseNow,
      }),
    });
    await ctx.flushEvents();

    const queuedStatus = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(queuedStatus.queue.map((q) => [q.kind, q.selector])).toEqual([
      ["worktree", "api/fix-auth"],
      ["workspace", "stack/combo"],
    ]);
    expect(
      queuedStatus.entries.find((e) => e.selector === "api/main"),
    ).toMatchObject({
      protectedReason: "default-branch",
      queuedDueAt: null,
    });
    expect(
      queuedStatus.entries.find((e) => e.selector === "api/old-stale"),
    ).toMatchObject({
      protectedReason: "stale",
      queuedDueAt: null,
    });

    // Advance past grace window -> scheduled queue worker deletes both.
    ctx.advanceMs(16 * 60_000);
    await ctx.harness.behavior.runSchedule("cleanup-queue");

    expect(ctx.deletedEntryCalls).toEqual([
      {
        selector: "api/fix-auth",
        path: "/code/Repos/api/fix-auth",
        dryRun: undefined,
      },
      {
        selector: "stack/combo",
        path: "/code/Workspaces/stack/combo",
        dryRun: undefined,
      },
    ]);
    expect(ctx.entries.has("/code/Repos/api/main")).toBe(true);
    expect(ctx.entries.has("/code/Repos/api/fix-auth")).toBe(false);
    expect(ctx.entries.has("/code/Workspaces/stack/combo")).toBe(false);
  });

  it("retries blocked unmerged checkouts until merged and expires them after retryUnmergedDays", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 0, retryUnmergedDays: 2 },
      reviews: [],
      entries: sampleEntries(),
    });

    let prMerged = false;
    ctx.setEntryDeleteOutcome(({ selector, path }) =>
      prMerged
        ? null
        : {
            status: "blocked",
            selector,
            path,
            blockers: [
              `${selector}: branch is not proven integrated into origin/main.`,
            ],
          },
    );

    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-open-pr",
        environmentId: "env-wt-fix",
        archivedAt: baseNow,
      }),
    });
    await ctx.flushEvents();

    // First attempt is blocked -> stays queued for 1h retry.
    const r1 = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
    })) as CleanupRunResult;
    expect(r1.deleted).toEqual([]);
    expect(r1.blocked).toEqual([
      {
        kind: "worktree",
        selector: "api/fix-auth",
        path: "/code/Repos/api/fix-auth",
        blockers: [
          "api/fix-auth: branch is not proven integrated into origin/main.",
        ],
      },
    ]);
    const st1 = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(st1.queue[0]).toMatchObject({
      selector: "api/fix-auth",
      attempts: 1,
      dueAt: baseNow + 60 * 60_000,
    });
    expect(
      st1.entries.find((e) => e.selector === "api/fix-auth")?.lastBlocker,
    ).toContain("not proven integrated");

    // Second attempt after 1h still blocked -> schedules 6h retry.
    ctx.advanceMs(60 * 60_000);
    await ctx.harness.behavior.callRpc("runCleanup", { hostId: "h1" });
    const st2 = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(st2.queue[0]).toMatchObject({
      attempts: 2,
      dueAt: baseNow + (60 + 360) * 60_000,
    });

    // PR merges before 2-day window ends -> next scheduled pass deletes it!
    prMerged = true;
    ctx.advanceMs(6 * 60 * 60_000);
    await ctx.harness.behavior.runSchedule("cleanup-queue");
    expect(ctx.entries.has("/code/Repos/api/fix-auth")).toBe(false);

    // Now test expiration after retryUnmergedDays on stack/combo.
    prMerged = false;
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-abandoned",
        environmentId: "env-ws-combo",
        archivedAt: baseNow + 7 * 60 * 60_000,
      }),
    });
    await ctx.flushEvents();
    ctx.advanceMs(3 * 86_400_000);
    await ctx.harness.behavior.runSchedule("cleanup-queue");

    const afterExpire = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(afterExpire.queue).toEqual([]);
    expect(afterExpire.history[0]).toMatchObject({
      kind: "workspace",
      selector: "stack/combo",
      outcome: "expired-blocked",
    });
    expect(ctx.entries.has("/code/Workspaces/stack/combo")).toBe(true);
  });

  it("protects parent worktree when a live thread runs in its sibling _tasks lane without tracking the parent on subagent archive", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 0 },
      reviews: [],
      entries: sampleEntries(),
    });

    // Subagent runs and archives inside sibling `_tasks/fix-auth/subtask` -> must NOT enqueue parent `api/fix-auth`.
    await ctx.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "t-subagent",
        environmentId: "env-wt-fix-task",
        archivedAt: null,
      }),
    });
    await ctx.flushEvents();
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-subagent",
        environmentId: "env-wt-fix-task",
        archivedAt: baseNow,
      }),
    });
    await ctx.flushEvents();

    const status = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(status.queue).toEqual([]);

    // While a live thread is inside sibling `_tasks/fix-auth/subtask`, `api/fix-auth` is protected as in-use!
    ctx.setLiveThreads([
      {
        id: "t-live-subagent",
        archivedAt: null,
        deletedAt: null,
        environmentPath: "/code/Repos/api/_tasks/fix-auth/subtask",
        environmentHostId: "h1",
      },
    ]);
    const sweep = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      allUnused: true,
      kinds: ["worktree"],
    })) as CleanupRunResult;
    expect(sweep.deleted).toEqual([]);
    expect(sweep.skippedInUse).toEqual([
      {
        kind: "worktree",
        selector: "api/fix-auth",
        path: "/code/Repos/api/fix-auth",
      },
    ]);
    expect(sweep.skippedProtected).toEqual([
      {
        kind: "worktree",
        selector: "api/main",
        path: "/code/Repos/api/main",
        reason: "default-branch",
      },
      {
        kind: "worktree",
        selector: "api/old-stale",
        path: "/code/Repos/api/old-stale",
        reason: "stale",
      },
    ]);
    expect(ctx.deletedEntryCalls).toHaveLength(0);
  });

  it("does not let a Workforest group-root BB project block child workspace cleanup, while a pinned checkout project still protects it", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      reviews: [],
      entries: sampleEntries(),
    });

    // Project pinned to parent template group root `/code/Workspaces/stack` should NOT block `/code/Workspaces/stack/combo`.
    // Project pinned directly to `/code/Repos/api/fix-auth` SHOULD protect `api/fix-auth`.
    ctx.setProjects([
      {
        id: "proj-group",
        name: "stack",
        sources: [{ hostId: "h1", path: "/code/Workspaces/stack" }],
      },
      {
        id: "proj-pinned",
        name: "api / fix-auth",
        sources: [{ hostId: "h1", path: "/code/Repos/api/fix-auth" }],
      },
    ]);

    const sweep = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      dryRun: true,
      allUnused: true,
      kinds: ["worktree", "workspace"],
    })) as CleanupRunResult;

    expect(sweep.deleted).toEqual([
      {
        kind: "workspace",
        selector: "stack/combo",
        path: "/code/Workspaces/stack/combo",
        source: "manual-sweep",
      },
    ]);
    expect(sweep.skippedInUse).toEqual([
      {
        kind: "worktree",
        selector: "api/fix-auth",
        path: "/code/Repos/api/fix-auth",
      },
    ]);
  });

  it("supports workspaceOrphanSweepMode, workspaceOrphanMinAgeDays, host-protected default branches, and CLI --kind/--selector", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: {
        workspaceOrphanSweepMode: "preview",
        workspaceOrphanMinAgeDays: 7,
      },
      reviews: [],
      entries: [
        ...sampleEntries(),
        {
          selector: "next/canary",
          type: "worktree",
          groupName: "next",
          changeName: "canary",
          path: "/code/Repos/next/canary",
          state: "ready",
          repository: "next",
          modifiedAtMs: baseNow - 30 * 86_400_000,
        },
      ],
    });

    ctx.setEntryDeleteOutcome(({ selector, path }) =>
      selector === "next/canary"
        ? {
            status: "protected",
            selector,
            path,
            blockers: [
              "Refusing to delete canonical default-branch checkout (canary).",
            ],
          }
        : null,
    );

    // Mode "preview" -> scheduled orphan sweep does nothing.
    await ctx.harness.behavior.runSchedule("cleanup-orphan-sweep");
    expect(ctx.deletedEntryCalls).toHaveLength(0);

    // CLI `--kind workspace --selector stack/combo --dry-run --all-unused` targets only that workspace.
    const cliTargeted = await ctx.harness.behavior.runCli([
      "cleanup",
      "run",
      "h1",
      "--dry-run",
      "--all-unused",
      "--kind",
      "workspace",
      "--selector",
      "stack/combo",
    ]);
    expect(cliTargeted.exitCode).toBe(0);
    const targeted = JSON.parse(cliTargeted.stdout) as CleanupRunResult;
    expect(targeted.deleted).toEqual([
      {
        kind: "workspace",
        selector: "stack/combo",
        path: "/code/Workspaces/stack/combo",
        source: "manual-sweep",
      },
    ]);
    expect(targeted.skippedProtected).toEqual([]);

    // Rejects invalid --kind flag.
    const badCli = await ctx.harness.behavior.runCli([
      "cleanup",
      "run",
      "h1",
      "--kind",
      "invalid",
    ]);
    expect(badCli.exitCode).toBe(1);

    // Switch workspaceOrphanSweepMode to "auto" -> deletes aged `stack/combo` (12d >= 7d),
    // skips `api/fix-auth` (2d < 7d), and puts `next/canary` into `skippedProtected`.
    await ctx.harness.behavior.setSettings({
      workspaceOrphanSweepMode: "auto",
    });
    await ctx.harness.behavior.runSchedule("cleanup-orphan-sweep");
    expect(ctx.entries.has("/code/Workspaces/stack/combo")).toBe(false);
    expect(ctx.entries.has("/code/Repos/api/fix-auth")).toBe(true);
    expect(ctx.entries.has("/code/Repos/next/canary")).toBe(true);
  });
});
