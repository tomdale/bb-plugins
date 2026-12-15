import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { detail } from "./fixtures.js";

const commands = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../workforest.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../workforest.js")>();
  return {
    ...original,
    createWorkforest: () => ({
      detail: async () => detail,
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
  vi.resetModules();
});
async function setup() {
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
});
