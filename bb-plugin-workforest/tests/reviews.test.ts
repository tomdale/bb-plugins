import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverReviewWorktrees } from "../reviews.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempReviewsRoot() {
  const dir = await mkdtemp(join(tmpdir(), "wf-reviews-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("discoverReviewWorktrees", () => {
  it("returns empty array when reviews root does not exist", async () => {
    const root = join(tmpdir(), `wf-missing-${Date.now()}-${Math.random()}`);
    expect(await discoverReviewWorktrees(root)).toEqual([]);
  });

  it("discovers existing PR review worktrees while excluding deleted entries, base checkouts, and traversal paths", async () => {
    const root = await makeTempReviewsRoot();
    const apiDir = join(root, "api");
    await mkdir(join(apiDir, ".workforest"), { recursive: true });
    await mkdir(join(apiDir, "api"), { recursive: true });
    await mkdir(join(apiDir, "pr-101"), { recursive: true });
    await mkdir(join(apiDir, "pr-202"), { recursive: true });
    await mkdir(join(root, "outside"), { recursive: true });

    await writeFile(
      join(apiDir, ".workforest", "workspace.json"),
      JSON.stringify({
        workspace: {
          version: "1",
          type: "review",
          review: { owner: "acme", repo: "api" },
        },
        review_worktrees: [
          {
            pr_number: 101,
            path: "pr-101",
            branch: "alice/fix",
            created_at: "2026-10-01T10:00:00.000Z",
          },
          {
            pr_number: 101,
            path: "./pr-101",
            branch: "alice/fix",
            created_at: "2026-10-01T10:00:00.000Z",
          },
          {
            pr_number: 202,
            path: "pr-202",
            branch: "bob/feat",
            created_at: "2026-10-02T10:00:00.000Z",
          },
          {
            pr_number: 303,
            path: "pr-303-deleted",
            branch: "old/gone",
            created_at: "2026-09-01T10:00:00.000Z",
          },
          {
            pr_number: 404,
            path: "api",
            branch: "main",
            created_at: "2026-09-01T10:00:00.000Z",
          },
          {
            pr_number: 505,
            path: "../outside",
            branch: "evil/escape",
            created_at: "2026-09-01T10:00:00.000Z",
          },
          {
            pr_number: 606,
            path: ".",
            branch: "evil/root",
            created_at: "2026-09-01T10:00:00.000Z",
          },
        ],
      }),
    );

    const reviews = await discoverReviewWorktrees(root);
    expect(reviews).toEqual([
      {
        selector: "api#202",
        owner: "acme",
        repo: "api",
        prNumber: 202,
        path: join(apiDir, "pr-202"),
        branch: "bob/feat",
        createdAtMs: Date.parse("2026-10-02T10:00:00.000Z"),
      },
      {
        selector: "api#101",
        owner: "acme",
        repo: "api",
        prNumber: 101,
        path: join(apiDir, "pr-101"),
        branch: "alice/fix",
        createdAtMs: Date.parse("2026-10-01T10:00:00.000Z"),
      },
    ]);
  });
});
