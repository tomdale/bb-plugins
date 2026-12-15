import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, type Job, type WorkforestSource } from "./contracts.js";
import { discoverReviewWorktrees } from "./reviews.js";
import {
  buildOperation,
  createWorkforest,
  extractJsonEnvelope,
  extractWfErrorMessage,
  isProtectedChangeName,
  isWithin,
  parseEnvelope,
  runCommand,
} from "./workforest.js";

const jobs = new Map<string, Job>();
let running: Promise<void> | null = null;
let controller: AbortController | null = null;
let taskRunning = false;
let cleanupRunning = false;
let sourceCatalog: { expires: number; items: WorkforestSource[] } | undefined;
let directoryCache:
  | {
      expires: number;
      dirs: { repos: string; workspaces: string; reviews: string | null };
    }
  | undefined;

async function resolvedDirectories(signal: AbortSignal) {
  if (directoryCache && directoryCache.expires > Date.now())
    return directoryCache.dirs;
  const configText = await runCommand(["config", "show", "--json"], { signal });
  const config = parseEnvelope(
    configText,
    z.object({
      resolvedDirectories: z.object({
        repos: z.string().startsWith("/"),
        workspaces: z.string().startsWith("/"),
        reviews: z.string().startsWith("/").optional(),
      }),
    }),
  );
  const dirs = {
    repos: config.resolvedDirectories.repos,
    workspaces: config.resolvedDirectories.workspaces,
    reviews: config.resolvedDirectories.reviews ?? null,
  };
  directoryCache = { expires: Date.now() + 30000, dirs };
  return dirs;
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return resolve(path);
    throw error;
  }
}

const GIT_CLEANLINESS_BUDGET_MS = 60_000;

async function checkWorkingTreeClean(
  label: string,
  targetPath: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | null> {
  if (timeoutMs <= 0) {
    return `${label}: cleanliness check budget exceeded at ${targetPath}.`;
  }
  try {
    const output = await runCommand(
      ["status", "--porcelain", "--untracked-files=all"],
      {
        executable: "git",
        cwd: targetPath,
        signal,
        timeoutMs: Math.min(30_000, timeoutMs),
      },
    );
    if (output.trim().length > 0) {
      return `${label}: checkout has uncommitted or untracked changes at ${targetPath}.`;
    }
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `${label}: cleanliness check failed at ${targetPath}: ${message}`;
  }
}

async function sources(signal: AbortSignal): Promise<WorkforestSource[]> {
  if (sourceCatalog && sourceCatalog.expires > Date.now())
    return sourceCatalog.items;
  const [dirs, templates, cacheText] = await Promise.all([
    resolvedDirectories(signal),
    createWorkforest(signal).templates(),
    runCommand(["cache", "list", "--json"], { signal }),
  ]);
  const cache = parseEnvelope(
    cacheText,
    z.array(
      z.object({
        name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
        slug: z.string().min(1),
      }),
    ),
  );
  const items = [
    ...templates.map((template) => ({
      id: `template:${template.id}`,
      kind: "template" as const,
      name: template.id,
      source: `@${template.id}`,
      path: join(dirs.workspaces, template.id),
      description: template.config.description,
    })),
    ...cache.map((repo) => ({
      id: `repository:${repo.slug}`,
      kind: "repository" as const,
      name: repo.name,
      source: repo.slug,
      path: join(dirs.repos, repo.name),
    })),
  ];
  sourceCatalog = { expires: Date.now() + 30000, items };
  return items;
}
export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    sources: (_, context) => sources(context.signal),
    ensureSource: async ({ sourceId }, context) => {
      const source = (await sources(context.signal)).find(
        (source) => source.id === sourceId,
      );
      if (!source)
        throw new Error("Workforest source no longer exists. Refresh sources.");
      await mkdir(source.path, { recursive: true });
      return source;
    },
    inventory: (_, context) => createWorkforest(context.signal).inventory(),
    reviews: async (_, context) => {
      const dirs = await resolvedDirectories(context.signal);
      if (!dirs.reviews) return [];
      return discoverReviewWorktrees(dirs.reviews);
    },
    canonicalizePaths: async ({ paths }) => {
      const resolved: Record<string, string> = {};
      for (const path of new Set(paths)) {
        resolved[path] = await canonicalPath(path);
      }
      return resolved;
    },
    deleteReview: async ({ path, dryRun }, context) => {
      if (running || taskRunning || cleanupRunning)
        throw new Error(
          "Another Workforest operation is running on this machine.",
        );
      cleanupRunning = true;
      try {
        const dirs = await resolvedDirectories(context.signal);
        if (!dirs.reviews)
          throw new Error("Workforest reviews directory is not configured.");
        const list = await discoverReviewWorktrees(dirs.reviews);
        const requested = resolve(path);
        const requestedCanonical = await canonicalPath(requested);
        let matched =
          list.find((item) => resolve(item.path) === requested) ?? null;
        if (!matched) {
          for (const item of list) {
            if ((await canonicalPath(item.path)) === requestedCanonical) {
              matched = item;
              break;
            }
          }
        }
        if (!matched) {
          const reviewsRoot = resolve(dirs.reviews);
          if (requested !== reviewsRoot && isWithin(requested, reviewsRoot)) {
            try {
              await stat(requested);
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
                return {
                  status: "already-removed" as const,
                  selector: requested,
                  path: requested,
                };
              }
            }
          }
          throw new Error("Path is not an active Workforest review worktree.");
        }
        const args = dryRun
          ? ["delete", "--dry-run", "--json"]
          : ["delete", "--force", "--json"];
        const output = await runCommand(args, {
          cwd: matched.path,
          signal: context.signal,
          timeoutMs: 5 * 60 * 1000,
        });
        // `wf delete --json` prints a shell `cd` hint line before the JSON
        // envelope when invoked with cwd inside the removed review worktree.
        parseEnvelope(
          extractJsonEnvelope(output),
          z.object({
            type: z.literal("review-worktree"),
            path: z.string().startsWith("/"),
          }),
        );
        return {
          status: dryRun ? ("dry-run" as const) : ("deleted" as const),
          selector: matched.selector,
          path: matched.path,
        };
      } finally {
        cleanupRunning = false;
      }
    },
    deleteEntry: async ({ selector, path, dryRun }, context) => {
      if (running || taskRunning || cleanupRunning)
        throw new Error(
          "Another Workforest operation is running on this machine.",
        );
      cleanupRunning = true;
      try {
        const workforest = createWorkforest(context.signal);
        const [dirs, inv] = await Promise.all([
          resolvedDirectories(context.signal),
          workforest.inventory(),
        ]);
        const entries = [...inv.repositories, ...inv.workspaces];
        const requested = resolve(path);
        const matched =
          entries.find((item) => item.selector === selector) ?? null;
        if (!matched) {
          const reposRoot = resolve(dirs.repos);
          const workspacesRoot = resolve(dirs.workspaces);
          const insideManagedRoot =
            (requested !== reposRoot && isWithin(requested, reposRoot)) ||
            (requested !== workspacesRoot &&
              isWithin(requested, workspacesRoot));
          if (insideManagedRoot) {
            try {
              await stat(requested);
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
                return {
                  status: "already-removed" as const,
                  selector,
                  path: requested,
                  blockers: [],
                };
              }
            }
          }
          throw new Error("Path is not an active Workforest entry.");
        }

        const matchedPath = resolve(matched.path);
        if (
          matchedPath !== requested &&
          (await canonicalPath(matchedPath)) !==
            (await canonicalPath(requested))
        ) {
          throw new Error(
            "Workforest entry path no longer matches the requested checkout.",
          );
        }

        if (matched.state !== "ready") {
          return {
            status: "protected" as const,
            protectedReason: "stale" as const,
            selector: matched.selector,
            path: matched.path,
            blockers: [
              "Refusing to delete stale Workforest entry without --force.",
            ],
          };
        }

        if (isProtectedChangeName(matched.changeName)) {
          return {
            status: "protected" as const,
            protectedReason: "default-branch" as const,
            selector: matched.selector,
            path: matched.path,
            blockers: ["Refusing to delete canonical default-branch checkout."],
          };
        }

        const detail = await workforest.detail(matched.selector, {
          timeoutMs: 60_000,
        });
        if (matched.type === "worktree") {
          const canonicalRepo = detail.repositories.find(
            (repo) =>
              repo.defaultBranch !== null &&
              repo.defaultBranch.length > 0 &&
              (matched.changeName === repo.defaultBranch ||
                repo.branch === repo.defaultBranch),
          );
          if (canonicalRepo) {
            return {
              status: "protected" as const,
              protectedReason: "default-branch" as const,
              selector: matched.selector,
              path: matched.path,
              blockers: [
                `Refusing to delete canonical default-branch checkout (${canonicalRepo.defaultBranch}).`,
              ],
            };
          }
        }

        // Verify cleanliness for every repository and nested task directly with
        // fail-closed `git status` under a bounded aggregate budget: Workforest
        // treats git-status errors as clean and only checks nested task branch
        // merges, not dirty task files.
        const gitDeadline = Date.now() + GIT_CLEANLINESS_BUDGET_MS;
        const gitBlockers: string[] = [];
        for (const repo of detail.repositories) {
          const blocker = await checkWorkingTreeClean(
            repo.name,
            repo.path,
            context.signal,
            gitDeadline - Date.now(),
          );
          if (blocker) gitBlockers.push(blocker);
        }
        for (const task of detail.tasks) {
          const blocker = await checkWorkingTreeClean(
            `task ${task.selector}`,
            task.path,
            context.signal,
            gitDeadline - Date.now(),
          );
          if (blocker) gitBlockers.push(blocker);
        }
        if (gitBlockers.length > 0) {
          return {
            status: "blocked" as const,
            selector: matched.selector,
            path: matched.path,
            blockers: gitBlockers,
          };
        }

        const preview = await workforest.preview(matched.selector, {
          timeoutMs: 120_000,
        });
        if (preview.blocked) {
          return {
            status: "blocked" as const,
            selector: matched.selector,
            path: matched.path,
            blockers: preview.blockers.map((blocker) => blocker.message),
          };
        }
        if (dryRun) {
          return {
            status: "dry-run" as const,
            selector: matched.selector,
            path: matched.path,
            blockers: [],
          };
        }

        // Top-level worktrees and workspaces are always removed with non-forced `wf delete`
        // so dirty trees, unmerged branches, or unmerged nested tasks are never discarded.
        try {
          await workforest.delete(matched.selector, {
            timeoutMs: 5 * 60 * 1000,
          });
        } catch (error) {
          const message = extractWfErrorMessage(error);
          if (
            message.startsWith("Cannot delete ") &&
            message.includes("Blockers:")
          ) {
            return {
              status: "blocked" as const,
              selector: matched.selector,
              path: matched.path,
              blockers: [message],
            };
          }
          throw new Error(message);
        }

        return {
          status: "deleted" as const,
          selector: matched.selector,
          path: matched.path,
          blockers: [],
        };
      } finally {
        cleanupRunning = false;
      }
    },
    createEnvironment: async ({ name, source }, context) => {
      const output = await runCommand(["new", name, source, "--json"], {
        signal: context.signal,
        timeoutMs: 15 * 60 * 1000,
      });
      const result = parseEnvelope(
        output,
        z.object({
          targetPath: z.string().startsWith("/"),
          selector: z.string().min(1),
          outcome: z.string(),
        }),
      );
      return { path: result.targetPath, selector: result.selector };
    },
    createTask: async ({ selector, repository, name, setup }, context) => {
      if (running || taskRunning || cleanupRunning)
        throw new Error(
          "Another Workforest operation is running on this machine.",
        );
      taskRunning = true;
      try {
        const workforest = createWorkforest(context.signal);
        const detail = await workforest.detail(selector);
        const command = buildOperation(
          { kind: "task", selector, repository, name, setup },
          detail,
        );
        await runCommand([...command.args, "--json"], {
          cwd: command.cwd,
          signal: context.signal,
          timeoutMs: 15 * 60 * 1000,
        });
        const fresh = await workforest.detail(selector);
        const task = fresh.tasks.find(
          (task) => task.parentRepo === repository && task.slug === name,
        );
        if (!task)
          throw new Error(
            "Task was created but could not be resolved. Refresh Workforest status before retrying.",
          );
        return { path: task.path, branch: task.branch };
      } finally {
        taskRunning = false;
      }
    },
    templates: (_, context) => createWorkforest(context.signal).templates(),
    detail: ({ selector }, context) =>
      createWorkforest(context.signal).detail(selector),
    logs: ({ selector }, context) =>
      createWorkforest(context.signal).logs(selector),
    preview: ({ selector }, context) =>
      createWorkforest(context.signal).preview(selector),
    jobs: () => [...jobs.values()].reverse(),
    start: (operation, context) => {
      if (running || taskRunning || cleanupRunning)
        throw new Error(
          "Another Workforest operation is running on this machine. Wait for it to finish.",
        );
      const job: Job = {
        id: randomUUID(),
        label:
          operation.kind === "create"
            ? `Create ${operation.name}`
            : `${operation.kind}: ${operation.selector}`,
        state: "running",
        output: "",
        startedAt: Date.now(),
        finishedAt: null,
      };
      jobs.set(job.id, job);
      if (jobs.size > 30) jobs.delete(jobs.keys().next().value!);
      const lease = context.experimental_retainWorker();
      controller = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        context.lifecycle.signal,
      ]);
      // Mutations outlive the initiating RPC, but never the owning plugin generation.
      running = Promise.resolve().then(async () => {
        try {
          const detail =
            operation.kind === "create"
              ? undefined
              : await createWorkforest(signal).detail(operation.selector);
          const command = buildOperation(operation, detail);
          job.output = (
            await runCommand(command.args, {
              cwd: command.cwd,
              signal,
              timeoutMs: 15 * 60 * 1000,
            })
          ).slice(-24000);
          job.state = "succeeded";
        } catch (error) {
          job.state = "failed";
          job.output = error instanceof Error ? error.message : String(error);
        } finally {
          job.finishedAt = Date.now();
          try {
            await lease.dispose();
          } catch (error) {
            job.state = "failed";
            job.output += `\nWorker cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
          } finally {
            running = null;
            controller = null;
          }
        }
      });
      return { ...job };
    },
  },
  dispose: async () => {
    controller?.abort();
    await running;
  },
});
