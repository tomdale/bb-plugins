import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  batchInput,
  createInput,
  killInput,
  resumeInput,
  rpcContract,
  statusInput,
} from "./src/contracts.ts";
import { Subagents, type SubagentsOptions } from "./src/service.ts";
import type { StatusSummarizer } from "./src/summarizer.ts";
export { rpcContract } from "./src/contracts.ts";

const WORKER_INSTRUCTIONS =
  "Your owner receives your final message. Make your complete report your last message, and do not call tools or add a closing note after it.";

export default async function plugin(bb: BbPluginApi, options?: StatusSummarizer | SubagentsOptions) {
  const settings = bb.settings.define({
    maxDepth: {
      type: "number",
      label: "Maximum nesting depth",
      default: 2,
      experimental_schema: z.number().int().min(1).max(10),
    },
    maxConcurrent: {
      type: "number",
      label: "Maximum working subagents per original thread (more are queued)",
      default: 4,
      experimental_schema: z.number().int().min(1).max(32),
    },
    defaultTimeout: {
      type: "number",
      label: "Default timeout in seconds (0 = unlimited)",
      default: 1800,
      experimental_schema: z.number().int().min(0).max(86400),
    },
    worktreeRetentionHours: {
      type: "number",
      label: "Worktree retention after settling in hours (0 = until original thread archives)",
      default: 24,
      experimental_schema: z.number().int().min(0).max(720),
    },
    localSummariesOnly: {
      type: "boolean",
      label: "Local status summaries only (do not send excerpts to AI Gateway)",
      default: false,
    },
  });
  const service = new Subagents(bb, () => settings.get(), options);
  bb.agents.registerTool({
    name: "subagent_create",
    description:
      'Start a background subagent. Returns immediately with a run ID; completion is delivered to this thread. By default the worker uses this thread\'s environment and shares its files; coordinate edits. Optional directory (an absolute path on this thread\'s machine) starts it in that folder instead, reusing BB\'s environment there; worktree: true starts it in a new BB worktree cut from baseBranch (default: this thread\'s current branch) seeing committed work only, and keeps the worktree after settling so it can be resumed until the original thread archives, retention expires, or subagent_kill({ id, removeWorktree: true }). Inherits the calling thread\'s provider, model, reasoning level, service tier and permissions. Optional provider (an id such as codex or pi) starts the worker on another agent provider at its default model unless model is given; permissions are never raised above this thread\'s. model accepts a catalog id, its last path segments, or a display name; reasoningLevel overrides the inherited level. timeout is seconds (default 1800, 0 unlimited); omit unless you can estimate the runtime. Workers get time-check notices as the deadline nears, are asked to wrap up at it, and are stopped only after a grace period (10% of the timeout, 30–600 seconds); settled runs can be continued with subagent_resume. Above the working limit, runs queue (status "queued", threadId null) and start deeper runs first, then oldest; timeout starts when the turn begins. To start several and get one combined report, use subagent_batch. Users can detach a run into a child thread. Parent interruption does not kill its workers.',
    parameters: createInput,
    async execute(input, { threadId }) {
      const { run, warnings } = await service.create(threadId, input);
      const queuePosition = service.queuePositionFor(run);
      return JSON.stringify({
        id: run.id,
        title: run.title,
        status: run.status,
        threadId: run.threadId,
        providerId: run.providerId,
        model: run.model,
        reasoningLevel: run.reasoningLevel,
        workspace: {
          mode: run.workspace.mode,
          path: run.workspace.path ?? run.workspace.requestedPath,
          branch: run.workspace.branchName,
          baseBranch: run.workspace.baseBranch,
        },
        ...(queuePosition !== null ? { queuePosition } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    },
  });
  bb.agents.registerTool({
    name: "subagent_batch",
    description:
      "Start 2–16 background subagents as one batch and get one combined report in this thread when every member has settled (completed, failed, timed out, killed, or detached). Individual members do not report separately while the batch is open, so end your turn instead of polling. Members queue like subagent_create and inherit optional batch-level provider, model, reasoningLevel, timeout, directory, worktree, and baseBranch defaults. A member you resume while the batch is still open rejoins it; once every member settles and the batch closes, later resumes report on their own. Each member needs a finite timeout (timeout: 0 is rejected). The combined report shares about 96,000 characters across members; subagent_status({ id }) returns a member's full stored output.",
    parameters: batchInput,
    async execute(input, { threadId }) {
      const { batch, runs, warnings } = await service.createBatch(threadId, input);
      return JSON.stringify({
        batch: batch.id,
        title: batch.title,
        state: batch.state,
        runs: runs.map(run => {
          const queuePosition = service.queuePositionFor(run);
          return {
            id: run.id,
            title: run.title,
            status: run.status,
            threadId: run.threadId,
            providerId: run.providerId,
            model: run.model,
            reasoningLevel: run.reasoningLevel,
            ...(queuePosition !== null ? { queuePosition } : {}),
          };
        }),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    },
  });
  bb.agents.registerTool({
    name: "subagent_status",
    description:
      "Read a subagent's status and bounded output by run ID, inspect a batch by batch ID, or list up to 100 recent runs owned by this thread and its descendants. Full history is in each worker thread.",
    parameters: statusInput,
    execute: (input, { threadId }) => JSON.stringify(service.status(threadId, input)),
  });
  bb.agents.registerTool({
    name: "subagent_kill",
    description:
      "Stop an owned background subagent by run ID (or every unsettled member of a batch by batch ID) and preserve partial output; subagent_resume can continue it later. Killing a queued run removes it from the queue; a queued resume is cancelled and the run keeps its earlier result. Pass removeWorktree: true on a worktree run to release its retained worktree immediately. With no ID or batch, list owned runs. Cannot stop a detached session, yourself, peers, or ancestors.",
    parameters: killInput,
    async execute({ id, batch, reason, removeWorktree }, { threadId }) {
      const stopReason = reason ?? "Stopped by the owning agent.";
      if (batch) {
        return JSON.stringify(await service.killBatch(threadId, batch, stopReason, { removeWorktree }));
      }
      if (id) {
        return JSON.stringify(await service.kill(threadId, id, stopReason, { removeWorktree }));
      }
      return JSON.stringify(service.status(threadId));
    },
  });
  bb.agents.registerTool({
    name: "subagent_resume",
    description:
      "Continue a settled subagent you own (completed, failed, timed out, or killed) in its existing session, with a fresh time budget. Optional message steers it with new instructions; without one it continues where it left off. A completed subagent needs a message. At capacity, the resume queues the same way as subagent_create. A member resumed while its batch is still open rejoins the batch; once the batch closes, later resumes report on their own. Cannot resume working runs, queued runs, detached sessions, or peers' runs.",
    parameters: resumeInput,
    async execute(input, { threadId }) {
      const run = await service.resume(threadId, input);
      const queuePosition = service.queuePositionFor(run);
      return JSON.stringify({
        id: run.id,
        title: run.title,
        status: run.status,
        threadId: run.threadId,
        resumeCount: run.resumeCount,
        deadline: run.deadline,
        ...(queuePosition !== null ? { queuePosition } : {}),
      });
    },
  });
  let settingsDepth = (await settings.get()).maxDepth;
  bb.agents.configure(context => {
    const run = service.byThread(context.thread.id);
    const isAgentWorker = Boolean(run && run.control === "agent");
    return {
      tools: [
        ...(!run || run.depth < settingsDepth ? ["subagent_create", "subagent_batch"] : []),
        "subagent_status",
        "subagent_kill",
        "subagent_resume",
      ],
      skills: [],
      ...(isAgentWorker ? { instructions: WORKER_INSTRUCTIONS } : {}),
    };
  });
  settings.onChange(value => {
    settingsDepth = value.maxDepth;
    void service.drainAll().catch(cause => bb.log.warn(`Subagent settings drain: ${String(cause)}`));
  });
  const observe = (threadId: string, failure?: string, lastAssistantText?: string | null) => {
    void service.settle(threadId, failure, lastAssistantText).catch(cause => bb.log.warn(String(cause)));
  };
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => observe(thread.id, undefined, lastAssistantText));
  bb.events.on("thread.failed", ({ thread, error }) => observe(thread.id, error ?? "Worker failed."));
  bb.events.on("thread.active", ({ thread }) => service.observeActive(thread.id));
  bb.events.on("message.dispatched", ({ entry }) => service.observeMessageDispatched(entry));
  bb.events.on("message.cancelled", ({ entry }) => service.observeMessageCancelled(entry));
  bb.events.on("experimental_thread.events", ({ thread }) => service.noteThreadActivity(thread.id));
  bb.rpc.register(rpcContract, {
    list: ({ threadId }) => service.list(threadId),
    detach: ({ id }) => service.detach(id),
  });
  bb.http.route("GET", "/active-rows", () => Response.json({ roots: service.activeRoots() }));
  bb.background.service("reconcile", {
    async start(signal) {
      while (!signal.aborted) {
        await service.reconcile();
        if (signal.aborted) break;
        await new Promise<void>(resolve => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, 5000);
          signal.addEventListener("abort", done, { once: true });
        });
      }
    },
  });
  bb.onDispose(() => service.dispose());
}
