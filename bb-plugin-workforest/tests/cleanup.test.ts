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

interface TerminalSessionFixture {
  id?: string;
  hostId?: string;
  environmentId?: string | null;
  threadId?: string | null;
  initialCwd: string;
  status: "running" | "starting" | "disconnected" | "exited";
}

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
      "env-ws-combo-task",
      {
        id: "env-ws-combo-task",
        hostId: "h1",
        path: "/code/Workspaces/stack/combo/_tasks/subtask",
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
    environmentId?: string | null;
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
  let hostTerminals: TerminalSessionFixture[] = [];
  let envTerminals = new Map<string, TerminalSessionFixture[]>();
  let symlinks = new Map<string, string>();
  let deleteFailure: Error | null = null;
  let envGetFailure: ((envId: string) => Error | null) | null = null;
  let entryDeleteOutcome:
    | ((input: {
        selector: string;
        path: string;
        dryRun?: boolean;
      }) => Promise<DeleteEntryResult | null> | DeleteEntryResult | null)
    | null = null;
  const deletedCalls: Array<{ path: string; dryRun?: boolean }> = [];
  const deletedEntryCalls: Array<{
    selector: string;
    path: string;
    dryRun?: boolean;
  }> = [];

  function resolveSymlink(path: string): string {
    for (const [alias, real] of symlinks) {
      if (path === alias) return real;
      if (path.startsWith(`${alias}/`))
        return `${real}${path.slice(alias.length)}`;
    }
    return path;
  }

  function makeSession(item: TerminalSessionFixture, index: number) {
    return {
      id: item.id ?? `term-${index}`,
      hostId: item.hostId ?? "h1",
      environmentId: item.environmentId ?? null,
      threadId: item.threadId ?? null,
      initialCwd: item.initialCwd,
      status: item.status,
      cols: 80,
      rows: 24,
      createdAt: currentNow,
      exitCode: null,
      closeReason: null,
      lastUserInputAt: null,
      title: null,
    };
  }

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
          const forced = envGetFailure?.(environmentId);
          if (forced) throw forced;
          const env = environments.get(environmentId);
          if (!env) {
            throw Object.assign(new Error("Environment not found"), {
              status: 404,
              code: "environment_not_found",
            });
          }
          return env as never;
        },
        list: async ({ hostId }: { hostId?: string } = {}) =>
          [...environments.values()].filter(
            (env) => !hostId || env.hostId === hostId,
          ) as never,
      },
      terminals: {
        list: async ({ scope }) => {
          if (scope.kind === "environment") {
            const list = envTerminals.get(scope.environmentId) ?? [];
            return { sessions: list.map(makeSession) } as never;
          }
          if (scope.kind === "host_path") {
            return { sessions: hostTerminals.map(makeSession) } as never;
          }
          return { sessions: [] } as never;
        },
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
      if (method === "canonicalizePaths") {
        const { paths } = input as { paths: string[] };
        const result: Record<string, string> = {};
        for (const p of paths) result[p] = resolveSymlink(p);
        return result;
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
        const custom = await entryDeleteOutcome?.(req);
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
    setHostTerminals: (next: TerminalSessionFixture[]) => {
      hostTerminals = next;
    },
    setEnvTerminals: (next: Map<string, TerminalSessionFixture[]>) => {
      envTerminals = next;
    },
    setSymlinks: (next: Record<string, string>) => {
      symlinks = new Map(Object.entries(next));
    },
    setDeleteFailure: (err: Error | null) => {
      deleteFailure = err;
    },
    setEnvGetFailure: (fn: typeof envGetFailure) => {
      envGetFailure = fn;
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

    await ctx.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "t-multi",
        environmentId: "env-pr-100-sub",
        archivedAt: null,
      }),
    });
    await ctx.flushEvents();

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

  it("skips review worktrees still used by another live thread, BB project source, or open SDK terminal session", async () => {
    const ctx = await setupCleanup({ settings: { archiveGraceMinutes: 0 } });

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

    // Open BB host_path terminal (`sessions[].initialCwd`) protects pr-200; pinned project protects pr-100.
    ctx.setLiveThreads([]);
    ctx.setHostTerminals([
      { initialCwd: "/code/Reviews/front/pr-200/apps/web", status: "running" },
    ]);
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

  it("fails closed when listing live threads or terminals throws", async () => {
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

    ctx.harness.sdk.stub("threads.list", async () => []);
    ctx.harness.sdk.stub("terminals.list", async () => {
      throw new Error("terminal service unavailable");
    });
    await expect(
      ctx.harness.behavior.callRpc("runCleanup", {
        hostId: "h1",
        allUnused: true,
      }),
    ).rejects.toThrow("terminal service unavailable");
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

    await ctx.harness.behavior.runSchedule("cleanup-orphan-sweep");
    expect(ctx.deletedCalls).toHaveLength(0);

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

  it("tracks worktrees and workspaces across directory switches, ignores canonical main and workspace _tasks children, and cleans up after grace window", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 15 },
      reviews: [],
      entries: sampleEntries(),
    });

    // Delegated child thread inside workspace `_tasks/` must not enqueue parent workspace.
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-ws-child",
        environmentId: "env-ws-combo-task",
        archivedAt: baseNow,
      }),
    });
    await ctx.flushEvents();
    const afterChild = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(afterChild.queue).toEqual([]);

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

    // Orphan sweep must NOT bypass the active 15-minute archive grace window on 12-day-old `stack/combo`.
    ctx.advanceMs(5 * 60_000);
    await ctx.harness.behavior.setSettings({
      workspaceOrphanSweepMode: "auto",
    });
    await ctx.harness.behavior.runSchedule("cleanup-orphan-sweep");
    expect(ctx.deletedEntryCalls).toHaveLength(0);
    expect(ctx.entries.has("/code/Workspaces/stack/combo")).toBe(true);

    // Advance past grace window -> scheduled queue worker deletes both.
    ctx.advanceMs(11 * 60_000);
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

  it("protects worktrees and workspaces used by a live thread, open host/environment terminal, cross-host linked env, or symlink alias", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 0 },
      reviews: [],
      entries: sampleEntries(),
    });

    // 1. Queued worktree protected by a live thread inside its subdir.
    ctx.setLiveThreads([
      {
        id: "t-live-wt",
        archivedAt: null,
        deletedAt: null,
        environmentPath: "/code/Repos/api/fix-auth/services/auth",
        environmentHostId: "h1",
      },
    ]);
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-arch-wt",
        environmentId: "env-wt-fix",
        archivedAt: baseNow,
      }),
    });
    await ctx.flushEvents();

    const r1 = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      kinds: ["worktree"],
    })) as CleanupRunResult;
    expect(r1.deleted).toEqual([]);
    expect(r1.skippedInUse).toEqual([
      {
        kind: "worktree",
        selector: "api/fix-auth",
        path: "/code/Repos/api/fix-auth",
      },
    ]);
    expect(ctx.deletedEntryCalls).toHaveLength(0);
    const st1 = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(st1.history[0]).toMatchObject({
      kind: "worktree",
      selector: "api/fix-auth",
      outcome: "skipped-in-use",
    });

    // 2. Workspace protected by an environment-scoped BB terminal; worktree protected by cross-host linked env.
    ctx.setLiveThreads([
      {
        id: "t-remote-host",
        archivedAt: null,
        deletedAt: null,
        environmentPath: "/remote/other",
        environmentHostId: "h2",
        workEnvironmentIds: ["env-wt-fix"],
      },
    ]);
    ctx.setEnvTerminals(
      new Map([
        [
          "env-ws-combo",
          [
            {
              environmentId: "env-ws-combo",
              initialCwd: "/code/Workspaces/stack/combo/front",
              status: "running",
            },
          ],
        ],
      ]),
    );
    const r2 = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      allUnused: true,
      kinds: ["worktree", "workspace"],
    })) as CleanupRunResult;
    expect(r2.deleted).toEqual([]);
    expect(r2.skippedInUse.map((x) => x.selector).sort()).toEqual([
      "api/fix-auth",
      "stack/combo",
    ]);
    expect(ctx.deletedEntryCalls).toHaveLength(0);

    // 3. Symlinked live thread path protects canonical checkout.
    ctx.setEnvTerminals(new Map());
    ctx.setSymlinks({ "/links/fix-auth": "/code/Repos/api/fix-auth" });
    ctx.setLiveThreads([
      {
        id: "t-symlink",
        archivedAt: null,
        deletedAt: null,
        environmentPath: "/links/fix-auth/services/auth",
        environmentHostId: "h1",
      },
    ]);
    const r3 = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      allUnused: true,
      kinds: ["worktree"],
    })) as CleanupRunResult;
    expect(r3.deleted).toEqual([]);
    expect(r3.skippedInUse).toEqual([
      {
        kind: "worktree",
        selector: "api/fix-auth",
        path: "/code/Repos/api/fix-auth",
      },
    ]);
    expect(ctx.deletedEntryCalls).toHaveLength(0);

    // 4. Non-404 environment lookup failure (even with "not found" in message) fails closed.
    ctx.setLiveThreads([
      {
        id: "t-link-err",
        archivedAt: null,
        deletedAt: null,
        environmentPath: "/remote/other",
        environmentHostId: "h2",
        workEnvironmentIds: ["env-wt-fix"],
      },
    ]);
    ctx.setEnvGetFailure(() =>
      Object.assign(new Error("database connection not found"), {
        status: 500,
      }),
    );
    await expect(
      ctx.harness.behavior.callRpc("runCleanup", {
        hostId: "h1",
        allUnused: true,
        kinds: ["worktree"],
      }),
    ).rejects.toThrow("database connection not found");
    expect(ctx.deletedEntryCalls).toHaveLength(0);
  });

  it("re-checks cancellation and live protection mid-sweep while an earlier delete runs", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 0 },
      reviews: [],
      entries: sampleEntries(),
    });

    // Archive both api/fix-auth and stack/combo.
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-a",
        environmentId: "env-wt-fix",
        archivedAt: baseNow,
      }),
    });
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-b",
        environmentId: "env-ws-combo",
        archivedAt: baseNow + 1,
      }),
    });
    await ctx.flushEvents();

    // While `api/fix-auth` is deleting, unarchive `t-b` (cancelling `stack/combo` in SQLite).
    ctx.setEntryDeleteOutcome(async ({ selector, path }) => {
      if (selector === "api/fix-auth") {
        await ctx.harness.behavior.emitThreadEvent("thread.unarchived", {
          thread: makeThreadResponse({
            id: "t-b",
            environmentId: "env-ws-combo",
            archivedAt: null,
          }),
        });
        await ctx.flushEvents();
        ctx.entries.delete(path);
        return { status: "deleted", selector, path, blockers: [] };
      }
      return null;
    });

    const run = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      kinds: ["worktree", "workspace"],
    })) as CleanupRunResult;
    expect(run.deleted.map((d) => d.selector)).toEqual(["api/fix-auth"]);
    expect(ctx.deletedEntryCalls.map((c) => c.selector)).toEqual([
      "api/fix-auth",
    ]);
    expect(ctx.entries.has("/code/Workspaces/stack/combo")).toBe(true);
  });

  it("skips a checkout in an orphan sweep if its thread archives and starts a grace period mid-sweep", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 15 },
      reviews: [],
      entries: sampleEntries(),
    });

    // While `api/fix-auth` is deleted during an `--all-unused` sweep, `stack/combo`'s thread
    // archives and enqueues a fresh 15-minute grace window -> sweep must NOT delete `stack/combo`!
    ctx.setEntryDeleteOutcome(async ({ selector, path }) => {
      if (selector === "api/fix-auth") {
        await ctx.harness.behavior.emitThreadEvent("thread.archived", {
          thread: makeThreadResponse({
            id: "t-mid-sweep-archive",
            environmentId: "env-ws-combo",
            archivedAt: baseNow,
          }),
        });
        await ctx.flushEvents();
        ctx.entries.delete(path);
        return { status: "deleted", selector, path, blockers: [] };
      }
      return null;
    });

    const run = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      allUnused: true,
      kinds: ["worktree", "workspace"],
    })) as CleanupRunResult;
    expect(run.deleted.map((d) => d.selector)).toEqual(["api/fix-auth"]);
    expect(ctx.entries.has("/code/Workspaces/stack/combo")).toBe(true);
  });

  it("propagates dryRun: true without mutating entries, queue, or history", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 0 },
      reviews: [],
      entries: sampleEntries(),
    });

    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-dry",
        environmentId: "env-wt-fix",
        archivedAt: baseNow,
      }),
    });
    await ctx.flushEvents();

    const run = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      dryRun: true,
      allUnused: true,
      kinds: ["worktree", "workspace"],
    })) as CleanupRunResult;

    expect(run.dryRun).toBe(true);
    expect(run.deleted.map((d) => d.selector)).toEqual([
      "api/fix-auth",
      "stack/combo",
    ]);
    expect(ctx.deletedEntryCalls).toEqual([
      {
        selector: "api/fix-auth",
        path: "/code/Repos/api/fix-auth",
        dryRun: true,
      },
      {
        selector: "stack/combo",
        path: "/code/Workspaces/stack/combo",
        dryRun: true,
      },
    ]);
    expect(ctx.entries.has("/code/Repos/api/fix-auth")).toBe(true);
    expect(ctx.entries.has("/code/Workspaces/stack/combo")).toBe(true);
    const status = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(status.queue).toHaveLength(1);
    expect(status.history).toEqual([]);
  });

  it("retries blocked checkouts separately from transient error budget and enforces expiry before attempting delete", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 0, retryUnmergedDays: 5 },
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

    // 1. Blocked retries increment `blockedAttempts` (not transient `attempts`): 1h then 6h.
    const r1 = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      kinds: ["worktree"],
    })) as CleanupRunResult;
    expect(r1.blocked).toHaveLength(1);
    const st1 = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(st1.queue[0]).toMatchObject({
      attempts: 0,
      blockedAttempts: 1,
      dueAt: baseNow + 60 * 60_000,
    });

    // 8 more blocked retries (total 9 blockedAttempts) across 1h + 7*6h = 43h (< 5d).
    ctx.advanceMs(60 * 60_000);
    await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      kinds: ["worktree"],
    });
    for (let i = 0; i < 7; i++) {
      ctx.advanceMs(6 * 60 * 60_000);
      await ctx.harness.behavior.callRpc("runCleanup", {
        hostId: "h1",
        kinds: ["worktree"],
      });
    }
    const st9 = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(st9.queue[0]).toMatchObject({
      attempts: 0,
      blockedAttempts: 9,
    });

    // A single transient error after 9 blocked retries must NOT hit MAX_TRANSIENT_ATTEMPTS (10).
    ctx.setDeleteFailure(new Error("host busy"));
    ctx.advanceMs(6 * 60 * 60_000);
    await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      kinds: ["worktree"],
    });
    const stErr = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(stErr.queue[0]).toMatchObject({
      attempts: 1,
      blockedAttempts: 9,
    });

    // Clear error and merge PR inside the 5-day window -> deletes cleanly.
    ctx.setDeleteFailure(null);
    prMerged = true;
    ctx.advanceMs(5 * 60_000);
    await ctx.harness.behavior.runSchedule("cleanup-queue");
    expect(ctx.entries.has("/code/Repos/api/fix-auth")).toBe(false);

    // 2. Expiration MUST be checked BEFORE calling deleteEntry, even if PR merged after the window elapsed!
    prMerged = false;
    const wsArchivedAt = baseNow + 60 * 60 * 60_000;
    ctx.setNow(wsArchivedAt);
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-expire",
        environmentId: "env-ws-combo",
        archivedAt: wsArchivedAt,
      }),
    });
    await ctx.flushEvents();
    // First attempt is blocked -> enters blocked retry (`blockedAttempts = 1`).
    await ctx.harness.behavior.runSchedule("cleanup-queue");
    const callsBeforeExpiry = ctx.deletedEntryCalls.length;

    // Now PR merges on day 6 (past 5-day window) and host reconnects on day 7.
    prMerged = true;
    ctx.advanceMs(7 * 86_400_000);
    await ctx.harness.behavior.runSchedule("cleanup-queue");

    // Must NOT invoke deleteEntry after expiry; must expire and preserve workspace.
    expect(ctx.deletedEntryCalls.length).toBe(callsBeforeExpiry);
    expect(ctx.entries.has("/code/Workspaces/stack/combo")).toBe(true);
    const afterExpire = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(afterExpire.queue).toEqual([]);
    expect(afterExpire.history[0]).toMatchObject({
      kind: "workspace",
      selector: "stack/combo",
      outcome: "expired-blocked",
    });
  });

  it("probes missing inventory entries non-destructively and skips queued stale workspaces", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 0 },
      reviews: [],
      entries: sampleEntries(),
    });

    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-stale-later",
        environmentId: "env-ws-combo",
        archivedAt: baseNow,
      }),
    });
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-missing-inv",
        environmentId: "env-wt-fix",
        archivedAt: baseNow,
      }),
    });
    await ctx.flushEvents();

    // Workspace turns stale before due time; worktree disappears from inventory due to metadata glitch.
    ctx.entries.set("/code/Workspaces/stack/combo", {
      ...ctx.entries.get("/code/Workspaces/stack/combo")!,
      state: "stale",
    });
    ctx.entries.delete("/code/Repos/api/fix-auth");
    // Host rediscovers the entry during non-destructive probe -> must defer, NOT delete!
    ctx.setEntryDeleteOutcome(({ selector, path, dryRun }) => {
      if (selector === "api/fix-auth") {
        expect(dryRun).toBe(true);
        return { status: "dry-run", selector, path, blockers: [] };
      }
      return null;
    });

    const run = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      kinds: ["worktree", "workspace"],
    })) as CleanupRunResult;

    // Stale queued workspace is protected, never deleted.
    expect(run.skippedProtected).toEqual([
      {
        kind: "workspace",
        selector: "stack/combo",
        path: "/code/Workspaces/stack/combo",
        reason: "stale",
      },
    ]);
    // Missing inventory entry probed with dryRun: true and deferred instead of deleting.
    expect(run.deleted).toEqual([]);
    expect(run.errors).toHaveLength(1);
    expect(run.alreadyRemoved).toEqual([]);
    expect(ctx.deletedEntryCalls).toEqual([
      {
        selector: "api/fix-auth",
        path: "/code/Repos/api/fix-auth",
        dryRun: true,
      },
    ]);
    const st = (await ctx.harness.behavior.callRpc("cleanupStatus", {
      hostId: "h1",
    })) as CleanupStatus;
    expect(st.queue.map((q) => q.selector)).toEqual(["api/fix-auth"]);
  });

  it("protects parent worktree when a live thread runs in its sibling _tasks lane without tracking the parent on subagent archive", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 0 },
      reviews: [],
      entries: sampleEntries(),
    });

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

  it("preserves legacy review-only default, respects autoCleanupCheckoutsOnArchive = false, rejects whitespace RPC selector, and pins CLI flags", async () => {
    const ctx = await setupCleanup({
      initialNow: baseNow,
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
        {
          selector: "api/dirty-wt",
          type: "worktree",
          groupName: "api",
          changeName: "dirty-wt",
          path: "/code/Repos/api/dirty-wt",
          state: "ready",
          repository: "api",
          modifiedAtMs: baseNow - 20 * 86_400_000,
        },
      ],
    });

    ctx.setEntryDeleteOutcome(({ selector, path }) => {
      if (selector === "next/canary") {
        return {
          status: "protected",
          protectedReason: "default-branch",
          selector,
          path,
          blockers: [
            "Refusing to delete canonical default-branch checkout (canary).",
          ],
        };
      }
      if (selector === "api/dirty-wt") {
        return {
          status: "blocked",
          selector,
          path,
          blockers: ["api: uncommitted changes."],
        };
      }
      return null;
    });

    // 1. Default settings (no override) keep orphan sweeps in "preview" mode.
    await ctx.harness.behavior.runSchedule("cleanup-orphan-sweep");
    expect(ctx.deletedCalls).toHaveLength(0);
    expect(ctx.deletedEntryCalls).toHaveLength(0);

    // 2. Legacy unqualified `runCleanup({ allUnused: true })` targets ONLY review worktrees.
    const legacy = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      dryRun: true,
      allUnused: true,
    })) as CleanupRunResult;
    expect(legacy.deleted.map((d) => [d.kind, d.selector])).toEqual([
      ["review", "api#100"],
      ["review", "front#200"],
    ]);
    expect(ctx.deletedEntryCalls).toHaveLength(0);

    // 3. Whitespace-only RPC selector is rejected rather than widening to all entries.
    await expect(
      ctx.harness.behavior.callRpc("runCleanup", {
        hostId: "h1",
        allUnused: true,
        selector: "   ",
      }),
    ).rejects.toThrow();

    // 4. Orphan sweep asserts host `protected` and `blocked` outcomes explicitly.
    const orphanPreview = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      dryRun: true,
      includeOrphans: true,
      kinds: ["worktree", "workspace"],
    })) as CleanupRunResult;
    expect(orphanPreview.deleted.map((d) => d.selector)).toEqual([
      "stack/combo",
    ]);
    expect(orphanPreview.blocked).toEqual([
      {
        kind: "worktree",
        selector: "api/dirty-wt",
        path: "/code/Repos/api/dirty-wt",
        blockers: ["api: uncommitted changes."],
      },
    ]);
    expect(orphanPreview.skippedProtected).toContainEqual({
      kind: "worktree",
      selector: "next/canary",
      path: "/code/Repos/next/canary",
      reason: "default-branch",
    });

    // 5. CLI `--kind` and `--selector` tested independently, with `=` forms, `--kind all`, and errors.
    const cliKindOnly = await ctx.harness.behavior.runCli([
      "cleanup",
      "run",
      "h1",
      "--dry-run",
      "--all-unused",
      "--kind=worktree",
    ]);
    expect(cliKindOnly.exitCode).toBe(0);
    expect(
      (JSON.parse(cliKindOnly.stdout) as CleanupRunResult).deleted.map(
        (d) => d.selector,
      ),
    ).toEqual(["api/fix-auth"]);

    const cliSelectorOnly = await ctx.harness.behavior.runCli([
      "cleanup",
      "run",
      "h1",
      "--dry-run",
      "--all-unused",
      "--selector=stack/combo",
    ]);
    expect(cliSelectorOnly.exitCode).toBe(0);
    expect(
      (JSON.parse(cliSelectorOnly.stdout) as CleanupRunResult).deleted.map(
        (d) => d.selector,
      ),
    ).toEqual(["stack/combo"]);

    const cliConflict = await ctx.harness.behavior.runCli([
      "cleanup",
      "run",
      "h1",
      "--dry-run",
      "--all-unused",
      "--kind",
      "worktree",
      "--selector",
      "stack/combo",
    ]);
    expect(cliConflict.exitCode).toBe(0);
    expect(
      (JSON.parse(cliConflict.stdout) as CleanupRunResult).deleted,
    ).toEqual([]);

    const cliAll = await ctx.harness.behavior.runCli([
      "cleanup",
      "run",
      "h1",
      "--dry-run",
      "--all-unused",
      "--kind",
      "all",
    ]);
    expect(cliAll.exitCode).toBe(0);
    expect(
      (JSON.parse(cliAll.stdout) as CleanupRunResult).deleted.map(
        (d) => d.selector,
      ),
    ).toEqual(["api#100", "front#200", "api/fix-auth", "stack/combo"]);

    for (const badArgs of [
      ["cleanup", "run", "h1", "--kind"],
      ["cleanup", "run", "h1", "--kind", "invalid"],
      ["cleanup", "run", "h1", "--selector"],
      ["cleanup", "run", "h1", "--selector", "   "],
      ["cleanup", "run", "h1", "--bogus"],
    ]) {
      const bad = await ctx.harness.behavior.runCli(badArgs);
      expect(bad.exitCode).toBe(1);
    }

    // 6. `autoCleanupWorkspacesOnArchive: false` skips enqueue and scheduled sweeps.
    await ctx.harness.behavior.setSettings({
      autoCleanupWorkspacesOnArchive: false,
      archiveGraceMinutes: 0,
    });
    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-disabled-wt",
        environmentId: "env-wt-fix",
        archivedAt: baseNow,
      }),
    });
    await ctx.flushEvents();
    const disabledStatus = (await ctx.harness.behavior.callRpc(
      "cleanupStatus",
      { hostId: "h1" },
    )) as CleanupStatus;
    expect(disabledStatus.queue).toEqual([]);

    // 7. Switching `workspaceOrphanSweepMode` to "auto" deletes aged `stack/combo` only.
    await ctx.harness.behavior.setSettings({
      workspaceOrphanSweepMode: "auto",
      workspaceOrphanMinAgeDays: 7,
    });
    await ctx.harness.behavior.runSchedule("cleanup-orphan-sweep");
    expect(ctx.entries.has("/code/Workspaces/stack/combo")).toBe(false);
    expect(ctx.entries.has("/code/Repos/api/fix-auth")).toBe(true);
    expect(ctx.entries.has("/code/Repos/next/canary")).toBe(true);
    expect(ctx.entries.has("/code/Repos/api/dirty-wt")).toBe(true);
  });

  it("supports forceDue via runCleanup RPC for queued items still in their grace window", async () => {
    const baseNow = 1_700_000_000_000;
    const ctx = await setupCleanup({
      initialNow: baseNow,
      settings: { archiveGraceMinutes: 15 },
      entries: [
        {
          selector: "api/fix-auth",
          type: "worktree",
          groupName: "api",
          changeName: "fix-auth",
          path: "/code/Repos/api/fix-auth",
          state: "ready",
          repository: "api",
          modifiedAtMs: baseNow - 86_400_000,
        },
      ],
    });

    await ctx.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({
        id: "t-grace",
        environmentId: "env-wt-fix",
        archivedAt: baseNow,
      }),
    });
    await ctx.flushEvents();

    // Without forceDue, the queued worktree waits for its grace window.
    const deferred = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      dryRun: true,
      kinds: ["worktree"],
      selector: "api/fix-auth",
    })) as CleanupRunResult;
    expect(deferred.deleted).toEqual([]);

    // With forceDue: true, dry-run checks it immediately without deleting.
    const preview = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      dryRun: true,
      forceDue: true,
      kinds: ["worktree"],
      selector: "api/fix-auth",
    })) as CleanupRunResult;
    expect(preview.deleted.map((item) => item.selector)).toEqual([
      "api/fix-auth",
    ]);
    expect(ctx.entries.has("/code/Repos/api/fix-auth")).toBe(true);

    // Live run with forceDue: true deletes it safely.
    const deleted = (await ctx.harness.behavior.callRpc("runCleanup", {
      hostId: "h1",
      dryRun: false,
      forceDue: true,
      kinds: ["worktree"],
      selector: "api/fix-auth",
    })) as CleanupRunResult;
    expect(deleted.deleted.map((item) => item.selector)).toEqual([
      "api/fix-auth",
    ]);
    expect(ctx.entries.has("/code/Repos/api/fix-auth")).toBe(false);
  });
});
