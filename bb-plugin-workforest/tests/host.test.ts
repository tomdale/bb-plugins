import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { detail } from "./fixtures.js";

const commands = vi.hoisted(() => ({
  run: vi.fn(),
  inventory: vi.fn(),
  detail: vi.fn(),
  preview: vi.fn(),
  delete: vi.fn(),
}));
vi.mock("../workforest.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../workforest.js")>();
  return {
    ...original,
    createWorkforest: () => ({
      inventory: () => commands.inventory(),
      detail: (sel: string, opts?: { timeoutMs?: number }) =>
        commands.detail(sel, opts),
      preview: (sel: string, opts?: { timeoutMs?: number }) =>
        commands.preview(sel, opts),
      delete: (sel: string, opts?: { timeoutMs?: number }) =>
        commands.delete(sel, opts),
      templates: async () => [
        { id: "example+variant", repositories: ["o/r"], config: {} },
      ],
    }),
    runCommand: commands.run,
  };
});
const disposers: (() => Promise<void>)[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
  commands.run.mockReset();
  commands.inventory.mockReset();
  commands.detail.mockReset();
  commands.preview.mockReset();
  commands.delete.mockReset();
  vi.resetModules();
});
async function setup() {
  commands.detail.mockImplementation(async () => detail);
  commands.inventory.mockImplementation(async () => ({
    workspaces: [],
    repositories: [],
  }));
  commands.preview.mockImplementation(async (sel: string) => ({
    selector: sel,
    path: detail.path,
    blocked: false,
    blockers: [],
    notes: [],
  }));
  commands.delete.mockImplementation(async (sel: string) => ({
    action: "deleted",
    selector: sel,
    path: detail.path,
  }));
  const { default: entry } = await import("../host.js");
  const harness = experimental_createHostEntryHarness(entry);
  disposers.push(() => harness.experimental_dispose());
  return harness;
}
describe("host operation lifecycle", () => {
  it("maps templates and cached repositories to configured group roots and caches discovery", async () => {
    commands.run.mockImplementation(async (args) =>
      JSON.stringify({
        ok: true,
        data:
          args[0] === "config"
            ? {
                resolvedDirectories: {
                  repos: "/configured/repos",
                  workspaces: "/configured/workspaces",
                },
              }
            : [{ name: "repo", slug: "owner/repo" }],
      }),
    );
    const host = await setup();
    const catalog = await host.experimental_call("sources", null);
    expect(catalog).toEqual([
      {
        id: "template:example+variant",
        kind: "template",
        name: "example+variant",
        source: "@example+variant",
        path: "/configured/workspaces/example+variant",
      },
      {
        id: "repository:owner/repo",
        kind: "repository",
        name: "repo",
        source: "owner/repo",
        path: "/configured/repos/repo",
      },
    ]);
    const count = commands.run.mock.calls.length;
    await host.experimental_call("sources", null);
    expect(commands.run.mock.calls.length).toBe(count);
  });
  it("creates a task from the resolved repository and returns fresh metadata", async () => {
    commands.run.mockResolvedValue("created");
    const host = await setup();
    expect(
      await host.experimental_call("createTask", {
        selector: detail.selector,
        repository: "app",
        name: "tests",
        setup: true,
      }),
    ).toEqual({ path: detail.tasks[0]!.path, branch: detail.tasks[0]!.branch });
    expect(commands.run).toHaveBeenLastCalledWith(
      ["task", "new", "tests", "--setup", "--json"],
      expect.objectContaining({ cwd: detail.repositories[0]!.path }),
    );
  });
  it("serializes task creation with other machine mutations and releases failed tasks", async () => {
    let finish!: () => void;
    commands.run.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finish = () => resolve("created");
        }),
    );
    const host = await setup();
    const creating = host.experimental_call("createTask", {
      selector: detail.selector,
      repository: "app",
      name: "tests",
      setup: false,
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await expect(
      host.experimental_call("start", {
        kind: "create",
        name: "other",
        sources: ["o/r"],
      }),
    ).rejects.toThrow("Another");
    finish();
    await creating;
    commands.run.mockRejectedValue(new Error("failed"));
    await expect(
      host.experimental_call("createTask", {
        selector: detail.selector,
        repository: "app",
        name: "tests",
        setup: false,
      }),
    ).rejects.toThrow("failed");
    commands.run.mockResolvedValue("created");
    await expect(
      host.experimental_call("createTask", {
        selector: detail.selector,
        repository: "app",
        name: "tests",
        setup: false,
      }),
    ).resolves.toBeDefined();
  });
  it("returns immediately, prevents concurrent mutations, and records completion", async () => {
    let finish!: (value: string) => void;
    commands.run.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const host = await setup();
    const job = await host.experimental_call("start", {
      kind: "create",
      name: "demo",
      sources: ["o/r"],
    });
    expect(job.state).toBe("running");
    await expect(
      host.experimental_call("start", {
        kind: "create",
        name: "other",
        sources: ["o/r"],
      }),
    ).rejects.toThrow("Another");
    finish("created");
    await vi.waitFor(async () =>
      expect((await host.experimental_call("jobs", null))[0]?.state).toBe(
        "succeeded",
      ),
    );
  });
  it("releases the mutation lock after synchronous command validation fails", async () => {
    commands.run.mockResolvedValue("created");
    const host = await setup();
    await host.experimental_call("start", {
      kind: "create",
      name: "demo",
      sources: ["@template", "o/r"],
    });
    await vi.waitFor(async () =>
      expect((await host.experimental_call("jobs", null))[0]?.state).toBe(
        "failed",
      ),
    );
    await expect(
      host.experimental_call("start", {
        kind: "create",
        name: "valid",
        sources: ["o/r"],
      }),
    ).resolves.toBeDefined();
  });
  it("reports mutation failures instead of success", async () => {
    commands.run.mockRejectedValue(new Error("mirror fetch failed"));
    const host = await setup();
    await host.experimental_call("start", {
      kind: "create",
      name: "demo",
      sources: ["o/r"],
    });
    await vi.waitFor(async () =>
      expect((await host.experimental_call("jobs", null))[0]).toMatchObject({
        state: "failed",
        output: "mirror fetch failed",
      }),
    );
  });
  it("aborts detached work on plugin disposal", async () => {
    let signal: AbortSignal | undefined;
    commands.run.mockImplementation((_args, options) => {
      signal = options.signal;
      return new Promise((_resolve, reject) =>
        signal!.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        }),
      );
    });
    const host = await setup();
    await host.experimental_call("start", {
      kind: "create",
      name: "demo",
      sources: ["o/r"],
    });
    await host.experimental_dispose();
    expect(signal?.aborted).toBe(true);
  });
  it("lists and safely deletes PR review worktrees while rejecting base workspaces and unrelated paths", async () => {
    const reviewsRoot = await mkdtemp(join(tmpdir(), "wf-host-reviews-"));
    tempDirs.push(reviewsRoot);
    const repoDir = join(reviewsRoot, "api");
    const prPath = join(repoDir, "pr-42");
    const basePath = join(repoDir, "api");
    await mkdir(join(repoDir, ".workforest"), { recursive: true });
    await mkdir(prPath, { recursive: true });
    await mkdir(basePath, { recursive: true });
    await writeFile(
      join(repoDir, ".workforest", "workspace.json"),
      JSON.stringify({
        workspace: {
          version: "1",
          type: "review",
          review: { owner: "acme", repo: "api" },
        },
        review_worktrees: [
          {
            pr_number: 42,
            path: "pr-42",
            branch: "feat/check",
            created_at: "2026-10-05T12:00:00.000Z",
          },
        ],
      }),
    );

    commands.run.mockImplementation(async (args: string[]) => {
      if (args[0] === "config") {
        return JSON.stringify({
          ok: true,
          data: {
            resolvedDirectories: {
              repos: "/configured/repos",
              workspaces: "/configured/workspaces",
              reviews: reviewsRoot,
            },
          },
        });
      }
      if (args[0] === "delete") {
        const envelope = JSON.stringify({
          ok: true,
          data: {
            type: "review-worktree",
            selector: "api#42",
            path: prPath,
          },
        });
        return args.includes("--dry-run")
          ? envelope
          : `Run: cd ${repoDir}\n${envelope}\n`;
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const host = await setup();
    const listed = await host.experimental_call("reviews", null);
    expect(listed).toEqual([
      {
        selector: "api#42",
        owner: "acme",
        repo: "api",
        prNumber: 42,
        path: prPath,
        branch: "feat/check",
        createdAtMs: Date.parse("2026-10-05T12:00:00.000Z"),
      },
    ]);

    await expect(
      host.experimental_call("deleteReview", { path: basePath }),
    ).rejects.toThrow(/not an active Workforest review worktree/);
    await expect(
      host.experimental_call("deleteReview", { path: "/tmp/unrelated" }),
    ).rejects.toThrow(/not an active Workforest review worktree/);

    expect(
      await host.experimental_call("deleteReview", {
        path: prPath,
        dryRun: true,
      }),
    ).toEqual({ status: "dry-run", selector: "api#42", path: prPath });
    expect(commands.run).toHaveBeenLastCalledWith(
      ["delete", "--dry-run", "--json"],
      expect.objectContaining({ cwd: prPath }),
    );

    expect(
      await host.experimental_call("deleteReview", { path: prPath }),
    ).toEqual({ status: "deleted", selector: "api#42", path: prPath });
    expect(commands.run).toHaveBeenLastCalledWith(
      ["delete", "--force", "--json"],
      expect.objectContaining({ cwd: prPath }),
    );

    expect(
      await host.experimental_call("deleteReview", {
        path: join(repoDir, "pr-999-missing"),
      }),
    ).toEqual({
      status: "already-removed",
      selector: join(repoDir, "pr-999-missing"),
      path: join(repoDir, "pr-999-missing"),
    });
  });

  async function setupEntryFixture() {
    const root = await mkdtemp(join(tmpdir(), "wf-host-entries-"));
    tempDirs.push(root);
    const reposRoot = join(root, "repos");
    const workspacesRoot = join(root, "workspaces");
    const mainPath = join(reposRoot, "api", "main");
    const canaryNamePath = join(reposRoot, "next", "canary");
    const canaryBranchPath = join(reposRoot, "next", "alt-checkout");
    const featurePath = join(reposRoot, "api", "fix-bug");
    const staleWsPath = join(workspacesRoot, "stack", "stale-ws");
    const wsPath = join(workspacesRoot, "stack", "combo");
    const wsTaskPath = join(wsPath, "_tasks", "subtask");
    const untrackedPath = join(reposRoot, "api", "untracked-dir");
    await Promise.all(
      [
        mainPath,
        canaryNamePath,
        canaryBranchPath,
        featurePath,
        staleWsPath,
        wsPath,
        wsTaskPath,
        untrackedPath,
      ].map((dir) => mkdir(dir, { recursive: true })),
    );

    const host = await setup();
    commands.inventory.mockResolvedValue({
      repositories: [
        {
          selector: "api/main",
          type: "worktree",
          groupName: "api",
          changeName: "main",
          path: mainPath,
          state: "ready",
          repository: "api",
          modifiedAtMs: 1000,
        },
        {
          selector: "next/canary",
          type: "worktree",
          groupName: "next",
          changeName: "canary",
          path: canaryNamePath,
          state: "ready",
          repository: "next",
          modifiedAtMs: 1000,
        },
        {
          selector: "next/alt-checkout",
          type: "worktree",
          groupName: "next",
          changeName: "alt-checkout",
          path: canaryBranchPath,
          state: "ready",
          repository: "next",
          modifiedAtMs: 1000,
        },
        {
          selector: "api/fix-bug",
          type: "worktree",
          groupName: "api",
          changeName: "fix-bug",
          path: featurePath,
          state: "ready",
          repository: "api",
          modifiedAtMs: 1000,
        },
      ],
      workspaces: [
        {
          selector: "stack/combo",
          type: "template-workspace",
          groupName: "stack",
          changeName: "combo",
          path: wsPath,
          state: "ready",
          repos: ["api", "front"],
          modifiedAtMs: 1000,
        },
        {
          selector: "stack/stale-ws",
          type: "template-workspace",
          groupName: "stack",
          changeName: "stale-ws",
          path: staleWsPath,
          state: "stale",
          repos: [],
          modifiedAtMs: 1000,
        },
      ],
    });
    commands.detail.mockImplementation(async (sel: string) => {
      if (sel === "next/canary") {
        return {
          selector: sel,
          path: canaryNamePath,
          repositories: [
            {
              name: "next",
              path: canaryNamePath,
              branch: "feat/not-canary",
              defaultBranch: "canary",
              state: "clean",
              dirty: { total: 0 },
              ahead: 0,
              behind: 0,
              integrated: true,
              setup: null,
            },
          ],
          tasks: [],
        };
      }
      if (sel === "next/alt-checkout") {
        return {
          selector: sel,
          path: canaryBranchPath,
          repositories: [
            {
              name: "next",
              path: canaryBranchPath,
              branch: "canary",
              defaultBranch: "canary",
              state: "clean",
              dirty: { total: 0 },
              ahead: 0,
              behind: 0,
              integrated: true,
              setup: null,
            },
          ],
          tasks: [],
        };
      }
      if (sel === "stack/combo") {
        return {
          selector: sel,
          path: wsPath,
          repositories: [
            {
              name: "api",
              path: join(wsPath, "api"),
              branch: "feat/combo",
              defaultBranch: "main",
              state: "clean",
              dirty: { total: 0 },
              ahead: 0,
              behind: 0,
              integrated: true,
              setup: null,
            },
          ],
          tasks: [
            {
              selector: "api/subtask",
              parentRepo: "api",
              slug: "subtask",
              branch: "subtask",
              path: wsTaskPath,
              state: "ready",
              merged: true,
            },
          ],
        };
      }
      return {
        selector: sel,
        path: featurePath,
        repositories: [
          {
            name: "api",
            path: featurePath,
            branch: "feat/fix-bug",
            defaultBranch: "main",
            state: "clean",
            dirty: { total: 0 },
            ahead: 0,
            behind: 0,
            integrated: true,
            setup: null,
          },
        ],
        tasks: [],
      };
    });
    commands.run.mockImplementation(
      async (args: string[], opts?: { executable?: string }) => {
        if (opts?.executable === "git" && args[0] === "status") return "";
        if (args[0] === "config") {
          return JSON.stringify({
            ok: true,
            data: {
              resolvedDirectories: {
                repos: reposRoot,
                workspaces: workspacesRoot,
              },
            },
          });
        }
        throw new Error(`Unexpected command: ${args.join(" ")}`);
      },
    );
    return {
      host,
      root,
      reposRoot,
      workspacesRoot,
      mainPath,
      canaryNamePath,
      canaryBranchPath,
      featurePath,
      staleWsPath,
      wsPath,
      wsTaskPath,
      untrackedPath,
    };
  }

  it("protects canonical main, default-branch change names, checked-out default branches, and stale entries", async () => {
    const f = await setupEntryFixture();

    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "api/main",
        path: f.mainPath,
      }),
    ).toMatchObject({
      status: "protected",
      protectedReason: "default-branch",
      selector: "api/main",
    });
    expect(commands.detail).not.toHaveBeenCalled();

    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "stack/stale-ws",
        path: f.staleWsPath,
      }),
    ).toMatchObject({
      status: "protected",
      protectedReason: "stale",
      selector: "stack/stale-ws",
    });
    expect(commands.detail).not.toHaveBeenCalled();

    // Dynamic check 1: changeName matches defaultBranch even when checked-out branch differs.
    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "next/canary",
        path: f.canaryNamePath,
      }),
    ).toMatchObject({
      status: "protected",
      protectedReason: "default-branch",
      selector: "next/canary",
    });

    // Dynamic check 2: checked-out branch matches defaultBranch even when changeName differs.
    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "next/alt-checkout",
        path: f.canaryBranchPath,
      }),
    ).toMatchObject({
      status: "protected",
      protectedReason: "default-branch",
      selector: "next/alt-checkout",
    });
    expect(commands.preview).not.toHaveBeenCalled();
    expect(commands.delete).not.toHaveBeenCalled();
  });

  it("blocks deletion when a merged nested task is dirty or git status fails", async () => {
    const f = await setupEntryFixture();

    commands.run.mockImplementation(
      async (args: string[], opts?: { executable?: string; cwd?: string }) => {
        if (opts?.executable === "git" && args[0] === "status") {
          return opts.cwd === f.wsTaskPath ? "?? scratch.txt\n" : "";
        }
        if (args[0] === "config") {
          return JSON.stringify({
            ok: true,
            data: {
              resolvedDirectories: {
                repos: f.reposRoot,
                workspaces: f.workspacesRoot,
              },
            },
          });
        }
        throw new Error(`Unexpected command: ${args.join(" ")}`);
      },
    );

    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "stack/combo",
        path: f.wsPath,
      }),
    ).toMatchObject({
      status: "blocked",
      selector: "stack/combo",
      blockers: [expect.stringContaining("task api/subtask")],
    });
    expect(commands.preview).not.toHaveBeenCalled();
    expect(commands.delete).not.toHaveBeenCalled();

    // Failed git status check must fail closed as blocked.
    commands.run.mockImplementation(
      async (args: string[], opts?: { executable?: string }) => {
        if (opts?.executable === "git" && args[0] === "status") {
          throw new Error("fatal: index file corrupt");
        }
        if (args[0] === "config") {
          return JSON.stringify({
            ok: true,
            data: {
              resolvedDirectories: {
                repos: f.reposRoot,
                workspaces: f.workspacesRoot,
              },
            },
          });
        }
        throw new Error(`Unexpected command: ${args.join(" ")}`);
      },
    );
    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "api/fix-bug",
        path: f.featurePath,
      }),
    ).toMatchObject({
      status: "blocked",
      selector: "api/fix-bug",
      blockers: [expect.stringContaining("cleanliness check failed")],
    });
    expect(commands.delete).not.toHaveBeenCalled();
  });

  it("handles blocked preview, dry-run, non-forced delete, and delete-time race blockers", async () => {
    const f = await setupEntryFixture();

    commands.preview.mockResolvedValueOnce({
      selector: "api/fix-bug",
      path: f.featurePath,
      blocked: true,
      blockers: [{ message: "api: feat/fix-bug is not proven integrated." }],
      notes: [],
    });
    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "api/fix-bug",
        path: f.featurePath,
      }),
    ).toEqual({
      status: "blocked",
      selector: "api/fix-bug",
      path: f.featurePath,
      blockers: ["api: feat/fix-bug is not proven integrated."],
    });
    expect(commands.delete).not.toHaveBeenCalled();

    commands.preview.mockResolvedValueOnce({
      selector: "api/fix-bug",
      path: f.featurePath,
      blocked: false,
      blockers: [],
      notes: [],
    });
    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "api/fix-bug",
        path: f.featurePath,
        dryRun: true,
      }),
    ).toEqual({
      status: "dry-run",
      selector: "api/fix-bug",
      path: f.featurePath,
      blockers: [],
    });
    expect(commands.delete).not.toHaveBeenCalled();

    commands.preview.mockResolvedValueOnce({
      selector: "stack/combo",
      path: f.wsPath,
      blocked: false,
      blockers: [],
      notes: [],
    });
    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "stack/combo",
        path: f.wsPath,
      }),
    ).toEqual({
      status: "deleted",
      selector: "stack/combo",
      path: f.wsPath,
      blockers: [],
    });
    expect(commands.delete).toHaveBeenCalledWith("stack/combo", {
      timeoutMs: 5 * 60 * 1000,
    });

    commands.preview.mockResolvedValueOnce({
      selector: "api/fix-bug",
      path: f.featurePath,
      blocked: false,
      blockers: [],
      notes: [],
    });
    commands.delete.mockRejectedValueOnce(
      new Error(
        JSON.stringify({
          ok: false,
          error: {
            kind: "operational",
            message:
              "Cannot delete api/fix-bug.\nBlockers:\n  - api: worktree has uncommitted changes.",
          },
        }),
      ),
    );
    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "api/fix-bug",
        path: f.featurePath,
      }),
    ).toMatchObject({
      status: "blocked",
      selector: "api/fix-bug",
      blockers: [expect.stringContaining("uncommitted changes")],
    });
  });

  it("distinguishes missing managed entries from existing untracked dirs, outside paths, path mismatches, and lock contention", async () => {
    const f = await setupEntryFixture();

    const missingManaged = join(f.reposRoot, "api", "gone-branch");
    expect(
      await f.host.experimental_call("deleteEntry", {
        selector: "api/gone-branch",
        path: missingManaged,
      }),
    ).toEqual({
      status: "already-removed",
      selector: "api/gone-branch",
      path: missingManaged,
      blockers: [],
    });

    // Existing directory inside managed root not in inventory must reject, not report already-removed.
    await expect(
      f.host.experimental_call("deleteEntry", {
        selector: "api/untracked-dir",
        path: f.untrackedPath,
      }),
    ).rejects.toThrow(/not an active/);

    // Missing path outside managed roots must reject.
    await expect(
      f.host.experimental_call("deleteEntry", {
        selector: "api/outside",
        path: "/tmp/wf-definitely-outside-missing-dir",
      }),
    ).rejects.toThrow(/not an active/);

    // Path mismatch for active selector must reject.
    await expect(
      f.host.experimental_call("deleteEntry", {
        selector: "api/fix-bug",
        path: join(f.reposRoot, "api", "wrong-path"),
      }),
    ).rejects.toThrow(/no longer matches/);

    // Host mutation lock prevents concurrent `start` while `deleteEntry` is running.
    let finishDelete!: () => void;
    commands.delete.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDelete = () =>
            resolve({
              action: "deleted",
              selector: "api/fix-bug",
              path: f.featurePath,
            });
        }),
    );
    const deleting = f.host.experimental_call("deleteEntry", {
      selector: "api/fix-bug",
      path: f.featurePath,
    });
    await vi.waitFor(() => expect(finishDelete).toBeTypeOf("function"));
    await expect(
      f.host.experimental_call("start", {
        kind: "create",
        name: "other",
        sources: ["o/r"],
      }),
    ).rejects.toThrow("Another");
    finishDelete();
    await deleting;
  });

  it("canonicalizes symlinked paths and preserves missing paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "wf-host-canon-"));
    tempDirs.push(root);
    const target = join(root, "real-dir");
    const link = join(root, "alias-dir");
    const missing = join(root, "does-not-exist");
    await mkdir(target, { recursive: true });
    await symlink(target, link);

    const host = await setup();
    const resolved = await host.experimental_call("canonicalizePaths", {
      paths: [link, target, missing],
    });
    const realTarget = await realpath(target);
    expect(resolved[link]).toBe(realTarget);
    expect(resolved[target]).toBe(realTarget);
    expect(resolved[missing]).toBe(missing);
  });
});
