import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  cleanupKindSchema,
  cleanupSettingsSchema,
  hostContract,
  rpcContract,
  targetSchema,
  type CleanupKind,
  type CleanupSettings,
  type Detail,
  type Entry,
  type WorkforestSource,
} from "./contracts.js";
import {
  findOwningEntry,
  isWithin,
  resolveCheckout,
  taskLaneRoot,
} from "./workforest.js";
import { registerCoordination } from "./coordination.js";
import { registerCleanup, type CleanupOptions } from "./cleanup.js";

import { WORKFOREST_ENVIRONMENT_PROVIDER_ID } from "./provider-id.js";
export { WORKFOREST_ENVIRONMENT_PROVIDER_ID } from "./provider-id.js";

/** A Workforest source is either a configured template or one repository. */
export const workforestEnvironmentInputs = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("new"),
      source: z.string().min(1).max(200),
    })
    .strict(),
  z
    .object({
      mode: z.literal("existing"),
      selector: z.string().min(1).max(200),
      path: z.string().startsWith("/").max(16384),
    })
    .strict(),
]);
type WorkforestEnvironmentInputs = z.infer<typeof workforestEnvironmentInputs>;

function belongsToSource(entry: Entry, source: WorkforestSource) {
  if (source.kind === "template")
    return (
      entry.groupName === source.name && entry.type === "template-workspace"
    );
  const root = source.path.replace(/\/$/u, "");
  return (
    entry.type === "worktree" &&
    entry.path.startsWith(`${root}/`) &&
    entry.selector.split("/", 1)[0] === source.name
  );
}

export { rpcContract } from "./contracts.js";

export function workforestNameFromTitle(title: string | null | undefined) {
  const name = (title ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return name || "work";
}

export default function plugin(bb: BbPluginApi, options?: CleanupOptions) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const settings = bb.settings.define({
    autoCleanupReviewsOnArchive: {
      type: "boolean",
      label: "Clean up PR review worktrees after threads archive",
      default: true,
    },
    autoCleanupWorkspacesOnArchive: {
      type: "boolean",
      label: "Clean up safe worktrees and workspaces after threads archive",
      default: true,
    },
    archiveGraceMinutes: {
      type: "number",
      label: "Minutes to wait after archiving before cleaning up checkouts",
      default: 15,
      experimental_schema: z.number().int().min(0).max(10080),
    },
    retryUnmergedDays: {
      type: "number",
      label:
        "Days to keep retrying archived checkouts blocked by safety checks",
      default: 14,
      experimental_schema: z.number().int().min(0).max(90),
    },
    reviewOrphanSweepMode: {
      type: "select",
      label: "Periodic sweep for unreferenced PR review worktrees",
      options: ["off", "preview", "auto"],
      default: "preview",
    },
    reviewOrphanMinAgeDays: {
      type: "number",
      label: "Minimum age in days for orphan review worktree sweep",
      default: 7,
      experimental_schema: z.number().int().min(0).max(365),
    },
    workspaceOrphanSweepMode: {
      type: "select",
      label: "Periodic sweep for unreferenced safe worktrees and workspaces",
      options: ["off", "preview", "auto"],
      default: "preview",
    },
    workspaceOrphanMinAgeDays: {
      type: "number",
      label: "Minimum age in days for orphan worktree and workspace sweep",
      default: 7,
      experimental_schema: z.number().int().min(0).max(365),
    },
  });
  function sanitizeSweepMode(value: unknown): "off" | "preview" | "auto" {
    return value === "off" || value === "preview" || value === "auto"
      ? value
      : "preview";
  }
  function sanitizeInt(
    value: unknown,
    fallback: number,
    min: number,
    max: number,
  ): number {
    return typeof value === "number" &&
      Number.isInteger(value) &&
      value >= min &&
      value <= max
      ? value
      : fallback;
  }
  async function readCleanupSettings(): Promise<CleanupSettings> {
    const raw = await settings.get();
    return cleanupSettingsSchema.parse({
      autoCleanupReviewsOnArchive:
        typeof raw.autoCleanupReviewsOnArchive === "boolean"
          ? raw.autoCleanupReviewsOnArchive
          : true,
      autoCleanupWorkspacesOnArchive:
        typeof raw.autoCleanupWorkspacesOnArchive === "boolean"
          ? raw.autoCleanupWorkspacesOnArchive
          : true,
      archiveGraceMinutes: sanitizeInt(raw.archiveGraceMinutes, 15, 0, 10080),
      retryUnmergedDays: sanitizeInt(raw.retryUnmergedDays, 14, 0, 90),
      reviewOrphanSweepMode: sanitizeSweepMode(raw.reviewOrphanSweepMode),
      reviewOrphanMinAgeDays: sanitizeInt(
        raw.reviewOrphanMinAgeDays,
        7,
        0,
        365,
      ),
      workspaceOrphanSweepMode: sanitizeSweepMode(raw.workspaceOrphanSweepMode),
      workspaceOrphanMinAgeDays: sanitizeInt(
        raw.workspaceOrphanMinAgeDays,
        7,
        0,
        365,
      ),
    });
  }
  const inventoryCache = new Map<
    string,
    { expires: number; result: ReturnType<typeof inventory> }
  >();
  async function inventory(hostId: string) {
    return host.call("inventory", null, { hostId });
  }
  async function cachedInventory(hostId: string) {
    const now = options?.now ?? (() => Date.now());
    const cached = inventoryCache.get(hostId);
    if (cached && cached.expires > now()) return cached.result;
    const result = inventory(hostId);
    inventoryCache.set(hostId, { expires: now() + 10000, result });
    try {
      return await result;
    } catch (error) {
      inventoryCache.delete(hostId);
      throw error;
    }
  }
  const coordination = registerCoordination(bb);
  const cleanup = registerCleanup(bb, host, readCleanupSettings, {
    ...options,
    cachedInventory,
    invalidateInventory: (hostId) => inventoryCache.delete(hostId),
  });
  const sourceProjects = new Map<string, Promise<{ projectId: string }>>();
  async function sourceProject(hostId: string, sourceId: string) {
    const key = JSON.stringify([hostId, sourceId]);
    const pending = sourceProjects.get(key);
    if (pending) return pending;
    const result = (async () => {
      const source = await host.call("ensureSource", { sourceId }, { hostId });
      const projects = await bb.sdk.projects.list();
      const project =
        projects.find((project) =>
          project.sources.some(
            (item) => item.hostId === hostId && item.path === source.path,
          ),
        ) ??
        (await bb.sdk.projects.create({
          name: source.name,
          source: { type: "local_path", hostId, path: source.path },
        }));
      await bb.storage.kv.set(
        `source:${JSON.stringify([project.id, hostId])}`,
        source,
      );
      return { projectId: project.id };
    })().finally(() => sourceProjects.delete(key));
    sourceProjects.set(key, result);
    return result;
  }
  async function projectSource(hostId: string, projectId: string) {
    const source = await bb.storage.kv.get<WorkforestSource>(
      `source:${JSON.stringify([projectId, hostId])}`,
    );
    const catalog = await projectSources(hostId, projectId);
    if (source && catalog.some((candidate) => candidate.id === source.id))
      return source;
    return catalog.length === 1 ? catalog[0]! : null;
  }
  async function projectPaths(hostId: string, projectId: string) {
    const project = await bb.sdk.projects.get({ projectId });
    return project.sources
      .filter((source) => source.hostId === hostId)
      .map((source) => source.path);
  }
  async function projectSources(hostId: string, projectId: string) {
    const project = await bb.sdk.projects.get({ projectId });
    const paths = new Set(
      project.sources
        .filter((source) => source.hostId === hostId)
        .map((source) => source.path),
    );
    const catalog = await host.call("sources", null, { hostId });
    const mapped = await bb.storage.kv.get<WorkforestSource>(
      `source:${JSON.stringify([projectId, hostId])}`,
    );
    const matches = catalog.filter((source) => paths.has(source.path));
    if (
      mapped &&
      paths.has(mapped.path) &&
      !matches.some((source) => source.id === mapped.id)
    )
      matches.push(mapped);
    return matches;
  }
  bb.experimental_environments.register({
    id: WORKFOREST_ENVIRONMENT_PROVIDER_ID,
    displayName: "Workforest workspace",
    description:
      "Create or attach a Workforest worktree or multi-repository workspace.",
    icon: "GitBranch",
    requires: { projectCheckout: true },
    inputs: workforestEnvironmentInputs,
    availability(context) {
      return context.projectCheckout === null
        ? {
            status: "unavailable",
            message: "Select a Workforest template or repository project.",
          }
        : { status: "available" };
    },
    policy: { retireGraceMs: null },
    experimental_existingPath: (inputs) =>
      inputs.mode === "existing" ? inputs.path : null,
    async validate(context) {
      const [scopedSources, selectedProjectPaths] = await Promise.all([
        projectSources(context.host.id, context.project.id),
        projectPaths(context.host.id, context.project.id),
      ]);
      const requestedSource =
        context.inputs.mode === "new" ? context.inputs.source : null;
      if (
        requestedSource !== null &&
        !scopedSources.some((candidate) => candidate.source === requestedSource)
      )
        return {
          action: "refuse",
          message: "Workspace source does not match the selected project.",
        };
      if (context.inputs.mode === "existing") {
        const inputs = context.inputs;
        const inventory = await host.call("inventory", null, {
          hostId: context.host.id,
        });
        if (
          ![...inventory.workspaces, ...inventory.repositories].some(
            (entry) =>
              entry.selector === inputs.selector &&
              entry.path === inputs.path &&
              ((selectedProjectPaths.includes(entry.path) &&
                (entry.type === "template-workspace" ||
                  entry.type === "worktree")) ||
                scopedSources.some((source) => belongsToSource(entry, source))),
          )
        )
          return {
            action: "refuse",
            message:
              "Checkout does not belong to the selected Workforest project.",
          };
      }
      return { action: "accept" };
    },
    async create(context) {
      if (context.inputs.mode === "existing") {
        if (!(await context.experimental_claimPath(context.inputs.path))) {
          return {
            status: "failed",
            message: "That Workforest checkout is already in use.",
          };
        }
        const detail = await host.call(
          "detail",
          { selector: context.inputs.selector },
          { hostId: context.host.id, signal: context.signal },
        );
        resolveCheckout(detail, context.inputs.path);
        const role = await coordination.identify(
          context.host.id,
          context.inputs.path,
        );
        if (role) await coordination.seed(context.thread.id, role);
        return {
          status: "created",
          path: context.inputs.path,
          ownsPath: false,
        };
      }
      const name = workforestNameFromTitle(
        context.thread.title ?? context.thread.titleFallback,
      );
      context.report.step(
        `Creating Workforest ${context.inputs.source} as ${name}…`,
      );
      try {
        const created = await host.call(
          "createEnvironment",
          { name, source: context.inputs.source },
          { hostId: context.host.id, signal: context.signal },
        );
        const role = await coordination.identify(context.host.id, created.path);
        if (role) await coordination.seed(context.thread.id, role);
        return { status: "created", path: created.path, ownsPath: true };
      } catch (error) {
        if (context.signal.aborted) throw error;
        return {
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async remove() {
      // Workforest deliberately owns workspace deletion. BB must not run `wf delete`
      // when a thread is archived because other tools or threads may still use it.
      return { status: "removed" };
    },
  });

  const pendingProjects = new Map<
    string,
    Promise<{ projectId: string; path: string }>
  >();
  function ensureProject(
    hostId: string,
    selector: string,
    requestedPath?: string,
  ) {
    const key = JSON.stringify([hostId, selector, requestedPath]);
    const pending = pendingProjects.get(key);
    if (pending) return pending;
    const result = (async () => {
      // Resolve on the machine again: a stale browser inventory must not register a removed checkout.
      const detail = await host.call("detail", { selector }, { hostId });
      const path = resolveCheckout(detail, requestedPath ?? detail.path);
      await coordination.identify(hostId, path);
      const projects = await bb.sdk.projects.list();
      const existing = projects.find((project) =>
        project.sources.some(
          (source) => source.hostId === hostId && source.path === path,
        ),
      );
      const project =
        existing ??
        (await bb.sdk.projects.create({
          name: selector.replace("/", " / "),
          source: { type: "local_path", hostId, path },
        }));
      return { projectId: project.id, path };
    })().finally(() => pendingProjects.delete(key));
    pendingProjects.set(key, result);
    return result;
  }
  bb.rpc.register(rpcContract, {
    sources: ({ hostId }) => host.call("sources", null, { hostId }),
    sourceProject: ({ hostId, sourceId }) => sourceProject(hostId, sourceId),
    projectSource: ({ hostId, projectId }) => projectSource(hostId, projectId),
    projectSources: ({ hostId, projectId }) =>
      projectSources(hostId, projectId),
    bootstrap: async () => {
      const [hosts, projects] = await Promise.all([
        bb.sdk.hosts.list(),
        bb.sdk.projects.list(),
      ]);
      return { hosts, projects };
    },
    project: ({ hostId, selector, path }) =>
      ensureProject(hostId, selector, path),
    inventory: ({ hostId }) => inventory(hostId),
    templates: ({ hostId }) => host.call("templates", null, { hostId }),
    detail: ({ hostId, selector }) =>
      host.call("detail", { selector }, { hostId }),
    logs: ({ hostId, selector }) => host.call("logs", { selector }, { hostId }),
    jobs: ({ hostId }) => host.call("jobs", null, { hostId }),
    preview: ({ hostId, selector }) =>
      host.call("preview", { selector }, { hostId }),
    cleanupStatus: ({ hostId }) => cleanup.status(hostId),
    runCleanup: ({
      hostId,
      dryRun,
      includeOrphans,
      allUnused,
      forceDue,
      kinds,
      selector,
    }) =>
      cleanup.runForHost(hostId, {
        dryRun,
        includeOrphans,
        allUnused,
        forceDue,
        kinds,
        selector,
      }),
    start: async ({ hostId, operation }) => {
      const result = await host.call("start", operation, { hostId });
      inventoryCache.delete(hostId);
      bb.realtime.publish("changed", { hostId });
      return result;
    },
    context: async ({ threadId }) => {
      const thread = await bb.sdk.threads.get({ threadId });
      if (!thread.environmentId) return null;
      const environment = await bb.sdk.environments.get({
        environmentId: thread.environmentId,
      });
      if (!environment.path)
        return { hostId: environment.hostId, entry: null, path: null };
      const data = await cachedInventory(environment.hostId);
      const entries = [...data.repositories, ...data.workspaces];
      let entry = findOwningEntry(entries, environment.path!);
      // Single-repository lanes live beside their parent, under <repo>/_tasks/<change>.
      // The layout only narrows candidates; fresh Workforest metadata establishes ownership.
      if (!entry) {
        for (const candidate of entries.filter(
          (entry) =>
            entry.type === "worktree" &&
            isWithin(environment.path!, taskLaneRoot(entry)),
        )) {
          const detail = await host.call(
            "detail",
            { selector: candidate.selector },
            { hostId: environment.hostId },
          );
          if (
            detail.tasks.some((task) => isWithin(environment.path!, task.path))
          ) {
            entry = candidate;
            break;
          }
        }
      }
      return { hostId: environment.hostId, entry, path: environment.path };
    },
  });

  bb.cli.register({
    name: "workforest",
    summary: "Inspect Workforest checkouts on an explicit BB machine",
    commands: [
      {
        name: "list",
        summary: "List managed checkouts",
        usage: "bb workforest list <host-id>",
      },
      {
        name: "status",
        summary: "Inspect checkout status",
        usage: "bb workforest status <host-id> <group/name>",
      },
      {
        name: "cleanup",
        summary: "Inspect or run safe Workforest checkout cleanup",
        usage:
          "bb workforest cleanup status <host-id> | run <host-id> [--dry-run] [--include-orphans] [--all-unused] [--kind review|worktree|workspace|all] [--selector <selector>]",
      },
    ],
    async run(argv) {
      const [command, ...rest] = argv;
      if (command === "cleanup") {
        const [subcommand, hostId, ...flags] = rest;
        const usage =
          "Usage: bb workforest cleanup status <host-id> | run <host-id> [--dry-run] [--include-orphans] [--all-unused] [--kind review|worktree|workspace|all] [--selector <selector>]";
        if (
          !hostId ||
          (subcommand !== "status" && subcommand !== "run") ||
          (subcommand === "status" && flags.length > 0)
        ) {
          return { exitCode: 1, stderr: usage };
        }
        let dryRun = false;
        let includeOrphans = false;
        let allUnused = false;
        const parsedKinds: CleanupKind[] = [];
        let selectorFilter: string | undefined;
        for (let i = 0; i < flags.length; i++) {
          const flag = flags[i]!;
          if (flag === "--dry-run") {
            dryRun = true;
          } else if (flag === "--include-orphans") {
            includeOrphans = true;
          } else if (flag === "--all-unused") {
            allUnused = true;
          } else if (flag === "--kind" || flag.startsWith("--kind=")) {
            const rawValue = flag.startsWith("--kind=")
              ? flag.slice("--kind=".length)
              : flags[++i];
            if (!rawValue) return { exitCode: 1, stderr: usage };
            for (const part of rawValue.split(",")) {
              const trimmed = part.trim();
              if (trimmed === "all") {
                for (const kind of [
                  "review",
                  "worktree",
                  "workspace",
                ] as const) {
                  if (!parsedKinds.includes(kind)) parsedKinds.push(kind);
                }
                continue;
              }
              const parsed = cleanupKindSchema.safeParse(trimmed);
              if (!parsed.success) return { exitCode: 1, stderr: usage };
              if (!parsedKinds.includes(parsed.data)) {
                parsedKinds.push(parsed.data);
              }
            }
          } else if (flag === "--selector" || flag.startsWith("--selector=")) {
            const rawValue = flag.startsWith("--selector=")
              ? flag.slice("--selector=".length)
              : flags[++i];
            if (!rawValue?.trim()) return { exitCode: 1, stderr: usage };
            selectorFilter = rawValue.trim();
          } else {
            return { exitCode: 1, stderr: usage };
          }
        }
        try {
          const result =
            subcommand === "status"
              ? await cleanup.status(hostId)
              : await cleanup.runForHost(hostId, {
                  dryRun,
                  includeOrphans,
                  allUnused,
                  ...(parsedKinds.length > 0 ? { kinds: parsedKinds } : {}),
                  ...(selectorFilter ? { selector: selectorFilter } : {}),
                });
          return { exitCode: 0, stdout: JSON.stringify(result, null, 2) };
        } catch (error) {
          return {
            exitCode: 1,
            stderr: error instanceof Error ? error.message : String(error),
          };
        }
      }
      const [hostId, selector, ...extra] = rest;
      if (
        !hostId ||
        extra.length ||
        !["list", "status"].includes(command ?? "") ||
        (command === "list" && selector)
      )
        return {
          exitCode: 1,
          stderr:
            "Usage: bb workforest list <host-id> | status <host-id> <group/name> | cleanup status|run <host-id>",
        };
      try {
        const result =
          command === "list"
            ? await inventory(hostId)
            : await host.call(
                "detail",
                targetSchema.pick({ selector: true }).parse({ selector }),
                { hostId },
              );
        const text = JSON.stringify(result, null, 2);
        if (Buffer.byteLength(text) > 200000)
          throw new Error(
            "Inventory is too large for CLI output. Use the Workforest UI.",
          );
        return { exitCode: 0, stdout: text };
      } catch (error) {
        return {
          exitCode: 1,
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
}
