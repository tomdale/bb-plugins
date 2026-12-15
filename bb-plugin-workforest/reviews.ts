import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { ReviewWorktree } from "./contracts.js";

const reviewMetadataSchema = z.object({
  workspace: z.object({
    type: z.literal("review"),
    review: z.object({
      owner: z.string().min(1),
      repo: z.string().min(1),
    }),
  }),
  review_worktrees: z
    .array(
      z.object({
        pr_number: z.number().int().positive(),
        path: z.string().min(1),
        branch: z.string().nullable().optional(),
        created_at: z.string().optional(),
      }),
    )
    .optional(),
});

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)
  );
}

function parseTimestamp(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Enumerates existing PR review worktrees under Workforest's configured `reviews` root.
 * Persistent `<reviews>/<repo>/<repo>` base review workspaces and historical deleted entries
 * in `.workforest/workspace.json` are excluded.
 */
export async function discoverReviewWorktrees(
  reviewsRoot: string,
): Promise<ReviewWorktree[]> {
  let rootEntries;
  try {
    rootEntries = await readdir(reviewsRoot, {
      withFileTypes: true,
      encoding: "utf8",
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw error;
  }

  const found: ReviewWorktree[] = [];
  const seenCanonical = new Set<string>();

  for (const dirEntry of rootEntries) {
    if (!dirEntry.isDirectory()) continue;
    const workspaceDir = resolve(reviewsRoot, dirEntry.name);
    let rawMeta: string;
    try {
      rawMeta = await readFile(
        join(workspaceDir, ".workforest", "workspace.json"),
        "utf8",
      );
    } catch {
      continue;
    }

    let parsedMeta: z.infer<typeof reviewMetadataSchema>;
    try {
      const parsed = reviewMetadataSchema.safeParse(JSON.parse(rawMeta));
      if (!parsed.success) continue;
      parsedMeta = parsed.data;
    } catch {
      continue;
    }

    const { owner, repo } = parsedMeta.workspace.review;
    const baseWorkspacePath = resolve(workspaceDir, repo);

    for (const item of parsedMeta.review_worktrees ?? []) {
      const worktreePath = resolve(workspaceDir, item.path);
      // Never target the workspace root, anything outside it, or the persistent `<repo>/<repo>` base checkout.
      if (!isStrictlyInside(workspaceDir, worktreePath)) continue;
      if (worktreePath === baseWorkspacePath) continue;

      let info;
      try {
        info = await stat(worktreePath);
      } catch {
        continue;
      }
      if (!info.isDirectory()) continue;

      const canonical = await canonicalPath(worktreePath);
      if (seenCanonical.has(canonical)) continue;
      seenCanonical.add(canonical);

      found.push({
        selector: `${repo}#${item.pr_number}`,
        owner,
        repo,
        prNumber: item.pr_number,
        path: worktreePath,
        branch:
          typeof item.branch === "string" && item.branch.trim()
            ? item.branch.trim()
            : null,
        createdAtMs: parseTimestamp(item.created_at) ?? info.mtimeMs,
      });
    }
  }

  found.sort((a, b) => b.createdAtMs - a.createdAtMs);
  return found;
}
