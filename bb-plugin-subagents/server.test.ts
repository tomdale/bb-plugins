import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  makePluginAgentConfigurationContext,
  experimental_scanPublicSdkOnly,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server.ts";
import type { BatchSummary, Run } from "./src/contracts.ts";
import type { SubagentsOptions } from "./src/service.ts";
import type { StatusSummarizer } from "./src/summarizer.ts";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
});

function catalogModel(model: string, efforts: string[]) {
  return {
    id: model,
    model,
    displayName: model,
    description: "",
    isDefault: false,
    defaultReasoningEffort: efforts[0]!,
    reasoningDiscovery: "known",
    supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: "" })),
  };
}

interface FakeEventRow {
  id: string;
  scope: { kind: "thread" } | { kind: "turn"; turnId: string };
  threadId: string;
  seq: number;
  createdAt: number;
  type: string;
  data: Record<string, unknown>;
}

async function setup(
  settings: Record<string, number> = {},
  options?: StatusSummarizer | SubagentsOptions,
) {
  const threads = new Map([
    [
      "origin",
      makeThreadResponse({
        id: "origin",
        projectId: "project",
        environmentId: "environment",
        providerId: "pi",
        status: "active",
      }),
    ],
  ]);
  const eventLog = new Map<string, FakeEventRow[]>();
  const queuedMessages = new Map<string, Record<string, unknown>[]>();
  const seqByThread = new Map<string, number>();
  let next = 0;
  let latestOutput = "Findings";
  const outputByThread = new Map<string, string>();
  const host = createFakePluginHost({
    pluginId: "subagents",
    settings,
    sdk: {
      providers: {
        models: async () => ({
          modelLoadError: null,
          models: [
            catalogModel("claude-opus-4-6", ["low", "medium", "high", "xhigh"]),
            catalogModel("claude-haiku-4-5", ["low", "medium"]),
          ],
          selectedOnlyModels: [],
        }) as never,
      },
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw new Error("missing thread");
          return thread;
        },
        defaultExecutionOptions: async () => ({
          model: "claude-opus-4-6",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
          serviceTier: "default",
          source: "client/thread/start",
        }),
        spawn: async args => {
          const thread = makeThreadResponse({
            id: `child-${++next}`,
            projectId: args.projectId,
            environmentId: "environment",
            providerId: args.providerId ?? "pi",
            status: "active",
            visibility: "hidden",
          });
          threads.set(thread.id, thread);
          return thread;
        },
        output: async ({ threadId }) => ({ output: outputByThread.get(threadId) ?? latestOutput }),
        events: {
          list: async args => {
            let rows = [...(eventLog.get(args.threadId) ?? [])];
            if (args.types && args.types.length > 0) {
              const allowed = new Set<string>(args.types);
              rows = rows.filter(row => allowed.has(row.type));
            }
            if (args.afterSeq !== undefined) {
              const after = Number(args.afterSeq);
              rows = rows.filter(row => row.seq > after);
            }
            if (args.beforeSeq !== undefined) {
              const before = Number(args.beforeSeq);
              rows = rows.filter(row => row.seq < before);
            }
            if (args.order === "desc") {
              rows.sort((a, b) => b.seq - a.seq);
            } else {
              rows.sort((a, b) => a.seq - b.seq);
            }
            const limit = args.limit ? Number(args.limit) : rows.length;
            return rows.slice(0, limit) as never;
          },
        },
        queuedMessages: {
          list: async ({ threadId }) => (queuedMessages.get(threadId) ?? []) as never,
        },
        queue: {
          list: async (args?: { threadId?: string }) => {
            if (args?.threadId) return (queuedMessages.get(args.threadId) ?? []) as never;
            return [...queuedMessages.values()].flat() as never;
          },
        },
        archive: async ({ threadId }) => {
          threads.get(threadId)!.archivedAt = 1;
          return { archived: 1 };
        },
        unarchive: async ({ threadId }) => {
          threads.get(threadId)!.archivedAt = null;
          return { ok: true };
        },
        stop: async () => ({ ok: true }),
        update: async ({ threadId, visibility, parentThreadId }) => {
          const thread = threads.get(threadId)!;
          if (visibility) thread.visibility = visibility;
          if (parentThreadId !== undefined) thread.parentThreadId = parentThreadId;
          return thread;
        },
        send: async () => ({ delivery: "sent", ok: true }) as never,
      },
    },
  });
  hosts.push(host);
  await plugin(host.bb, options);
  async function create(threadId = "origin", task = "Review code.", createOptions: Record<string, unknown> = {}) {
    const result = await host.harness.behavior.callAgentTool(
      "subagent_create",
      { task, ...createOptions },
      { threadId, projectId: "project" },
    );
    return JSON.parse(result as string) as {
      id: string;
      threadId: string;
      status: Run["status"];
      queuePosition?: number;
    };
  }
  async function list(threadId = "origin") {
    return host.harness.behavior.callRpc("list", { threadId }) as Promise<{ runs: Run[]; batches: BatchSummary[] }>;
  }
  function pushEvent(
    threadId: string,
    turnId: string | null,
    type: string,
    data: Record<string, unknown>,
  ): FakeEventRow {
    const seq = (seqByThread.get(threadId) ?? 0) + 1;
    seqByThread.set(threadId, seq);
    const row: FakeEventRow = {
      id: `evt-${threadId}-${seq}`,
      scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
      threadId,
      seq,
      createdAt: Date.now(),
      type,
      data,
    };
    const listForThread = eventLog.get(threadId) ?? [];
    listForThread.push(row);
    eventLog.set(threadId, listForThread);
    return row;
  }
  return {
    ...host,
    threads,
    eventLog,
    queuedMessages,
    pushEvent,
    create,
    list,
    setOutput(value: string, threadId?: string) {
      if (threadId) outputByThread.set(threadId, value);
      else latestOutput = value;
    },
  };
}

describe("background subagents", () => {
  it("creates hidden workers and records provider, model, thinking level, and initial status summary", async () => {
    const host = await setup();
    const run = await host.create("origin", "Inspect CSRF middleware across API routes.");
    expect(run.threadId).toBe("child-1");
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")[0]![0]).toMatchObject({
      environment: { type: "reuse", environmentId: "environment" },
      visibility: "hidden",
      lifecycleOwnerThreadId: "origin",
      providerId: "pi",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
      serviceTier: "default",
    });
    const stored = (await host.list()).runs[0]!;
    expect(stored).toMatchObject({
      status: "running",
      providerId: "pi",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
      statusSummary: "Inspect CSRF middleware across API routes.",
    });
  });

  it("starts a worker at a requested reasoning level the model supports", async () => {
    const host = await setup();
    await host.create("origin", "Deep review.", { reasoningLevel: "xhigh" });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")[0]![0]).toMatchObject({
      model: "claude-opus-4-6",
      reasoningLevel: "xhigh",
    });
    expect((await host.list()).runs[0]).toMatchObject({ reasoningLevel: "xhigh" });
  });

  it("rejects a reasoning level the selected model does not list, before spawning", async () => {
    const host = await setup();
    await expect(
      host.create("origin", "Quick check.", { model: "claude-haiku-4-5", reasoningLevel: "xhigh" }),
    ).rejects.toThrow(/not supported by pi\/claude-haiku-4-5\. Supported reasoning levels: low, medium/);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it("falls back to the selected model's default when it cannot run the inherited level", async () => {
    const host = await setup();
    await host.create("origin", "Quick check.", { model: "claude-haiku-4-5" });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")[0]![0]).toMatchObject({
      model: "claude-haiku-4-5",
      reasoningLevel: "low",
    });
  });

  it("backfills missing providerId, model, and reasoningLevel on historical runs from thread execution options", async () => {
    const host = await setup();
    const run = await host.create("origin", "Legacy run.");
    host.bb.storage
      .database()
      .prepare(
        "UPDATE runs SET data = json_remove(data, '$.providerId', '$.model', '$.reasoningLevel') WHERE id = ?",
      )
      .run(run.id);
    const hydrated = (await host.list()).runs[0]!;
    expect(hydrated).toMatchObject({
      providerId: "pi",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
    });
  });

  it("updates statusSummary when the subagent emits a new reply or after 30 seconds via the summarizer", async () => {
    const summarizerCalls: string[] = [];
    const host = await setup({}, async ({ excerpt }) => {
      summarizerCalls.push(excerpt);
      return `Summarized: ${excerpt}`;
    });
    const run = await host.create("origin", "Audit routes.");

    // 1. Immediate update when the subagent emits a new reply
    host.setOutput("Checked 6 of 10 routes so far.");
    await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: host.threads.get(run.threadId)!,
      sequence: 2,
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    expect((await host.list()).runs[0]!.statusSummary).toBe("Summarized: Checked 6 of 10 routes so far.");
    expect(summarizerCalls).toEqual(["Checked 6 of 10 routes so far."]);

    // 2. Periodic update after 30 seconds using an excerpt of latest output
    host.setOutput("Now checking OAuth callback state binding.");
    host.bb.storage
      .database()
      .prepare("UPDATE runs SET data = json_set(data, '$.summaryUpdatedAt', 1) WHERE id = ?")
      .run(run.id);
    const service = host.harness.behavior.runService("reconcile");
    await new Promise(resolve => setTimeout(resolve, 20));
    service.controller.abort();
    await service.done;
    expect((await host.list()).runs[0]!.statusSummary).toBe(
      "Summarized: Now checking OAuth callback state binding.",
    );
    expect(summarizerCalls).toEqual([
      "Checked 6 of 10 routes so far.",
      "Now checking OAuth callback state binding.",
    ]);
  });

  it("settles once, sends output, archives and releases the runtime", async () => {
    const host = await setup();
    const run = await host.create();
    host.threads.get(run.threadId!)!.status = "idle";
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: host.threads.get(run.threadId!)!,
      lastAssistantText: "All 14 routes verified.",
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: host.threads.get(run.threadId!)!,
      lastAssistantText: "All 14 routes verified.",
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    const stored = (await host.list()).runs[0]!;
    expect(stored).toMatchObject({
      status: "completed",
      output: "Findings",
      statusSummary: "Findings.",
      cleanupPending: false,
    });
    expect(host.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(host.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(1);
  });

  it("detaches a subagent into a visible child thread of its parent and suspends background lifecycle", async () => {
    const host = await setup();
    const run = await host.create();
    const detached = await host.harness.behavior.callRpc("detach", { id: run.id });
    expect(detached).toEqual({ threadId: run.threadId });
    expect(host.threads.get(run.threadId)!).toMatchObject({
      visibility: "visible",
      parentThreadId: "origin",
    });
    expect((await host.list()).runs).toHaveLength(0);
    expect(JSON.stringify(host.harness.inspection.sdk.callsTo("threads.send"))).toContain("detached subagent");
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: host.threads.get(run.threadId)!,
      lastAssistantText: "Findings",
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(host.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
    await expect(
      host.harness.behavior.callAgentTool("subagent_kill", { id: run.id }, { threadId: "origin" }),
    ).rejects.toThrow("detached");
  });

  it("enforces depth, ownership and queues above capacity without relying on metadata", async () => {
    const host = await setup({ maxDepth: 1, maxConcurrent: 2 });
    const a = await host.create();
    const b = await host.create();
    const c = await host.create();
    expect(c).toMatchObject({ status: "queued", threadId: null, queuePosition: 1 });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
    await expect(host.create(a.threadId!)).rejects.toThrow("depth");
    await expect(
      host.harness.behavior.callAgentTool("subagent_kill", { id: b.id }, { threadId: a.threadId! }),
    ).rejects.toThrow("another thread");
    await expect(
      host.harness.behavior.callAgentTool("subagent_status", { id: a.id }, { threadId: "stranger" }),
    ).rejects.toThrow("another thread");
  });

  it("notifies the root and the direct owner of changes to a nested run", async () => {
    const host = await setup({ maxDepth: 2 });
    const parent = await host.create();
    const signals = host.harness.inspection.realtimeSignals;
    const before = signals.length;
    const child = await host.create(parent.threadId, "Review error handling.");
    expect(signals.slice(before).filter(signal => signal.channel === "changed")).toEqual(
      expect.arrayContaining([
        { channel: "changed", payload: { threadId: "origin" } },
        { channel: "changed", payload: { threadId: parent.threadId } },
      ]),
    );
    expect((await host.list(parent.threadId)).runs.map(run => run.id)).toEqual([child.id]);
  });

  it("preserves partial output and stops before harvesting a killed run", async () => {
    const host = await setup();
    const run = await host.create();
    const result = await host.harness.behavior.callAgentTool(
      "subagent_kill",
      { id: run.id, reason: "stuck" },
      { threadId: "origin" },
    );
    expect(JSON.parse(result as string)).toMatchObject({
      status: "killed",
      output: "Findings",
      error: "stuck",
    });
    const calls = host.harness.inspection.sdk.calls.map(call => call.path);
    expect(calls.indexOf("threads.stop")).toBeLessThan(calls.indexOf("threads.output"));
  });

  it("reconciles completed workers and retries notification failures after reload", async () => {
    const host = await setup();
    const run = await host.create();
    host.threads.get(run.threadId)!.status = "idle";
    host.harness.inspection.sdk.stub("threads.send", async () => {
      throw new Error("offline");
    });
    const service = host.harness.behavior.runService("reconcile");
    await new Promise(resolve => setTimeout(resolve, 20));
    service.controller.abort();
    await service.done;
    expect((await host.list()).runs[0]!.notifications).toHaveLength(1);
    host.harness.inspection.sdk.stub("threads.send", async () => ({}) as never);
    const reloaded = await host.harness.lifecycle.reload(plugin);
    const resumed = reloaded.harness.behavior.runService("reconcile");
    await new Promise(resolve => setTimeout(resolve, 20));
    resumed.controller.abort();
    await resumed.done;
    expect(
      ((await reloaded.harness.behavior.callRpc("list", { threadId: "origin" })) as { runs: Run[] }).runs[0]!
        .notifications,
    ).toHaveLength(0);
    await reloaded.harness.lifecycle.dispose();
  });

  it("bounds list output independently of accumulated prompts and results", async () => {
    const host = await setup();
    await host.create("origin", "x".repeat(32000));
    const result = await host.harness.behavior.callAgentTool("subagent_status", {}, { threadId: "origin" });
    expect((result as string).length).toBeLessThan(2000);
    expect(result).not.toContain("task");
  });

  async function reconcileOnce(host: Awaited<ReturnType<typeof setup>>) {
    const service = host.harness.behavior.runService("reconcile");
    await new Promise(resolve => setTimeout(resolve, 20));
    service.controller.abort();
    await service.done;
  }

  function setRun(host: Awaited<ReturnType<typeof setup>>, id: string, fields: Record<string, unknown>) {
    const db = host.bb.storage.database();
    for (const [key, value] of Object.entries(fields)) {
      db.prepare(`UPDATE runs SET data = json_set(data, '$.${key}', json(?)) WHERE id = ?`).run(
        JSON.stringify(value),
        id,
      );
    }
  }

  const sentTo = (host: Awaited<ReturnType<typeof setup>>, threadId: string) =>
    host.harness.inspection.sdk
      .callsTo("threads.send")
      .map(call => call[0] as { threadId: string; mode: string; input: { text: string }[] })
      .filter(call => call.threadId === threadId);

  it("asks a worker to wrap up at the deadline instead of stopping it", async () => {
    const host = await setup();
    const run = await host.create("origin", "Review code.", { timeout: 600 });
    setRun(host, run.id, { deadline: 1 });
    await reconcileOnce(host);
    const [wrapUp] = sentTo(host, run.threadId);
    expect(wrapUp).toMatchObject({ mode: "steer-if-active" });
    expect(wrapUp!.input[0]!.text).toContain("Time limit reached");
    expect(host.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
    const [listed] = (await host.list()).runs;
    expect(listed).toMatchObject({ status: "winding-down" });
    expect(listed!.graceDeadline).toBeGreaterThan(Date.now() + 30_000);
    expect(await host.harness.behavior.fetchHttp("GET", "/active-rows").then(r => r.json())).toEqual({
      roots: [{ threadId: "origin", working: 1 }],
    });
  });

  it("shows a run as winding down while the wrap-up order is still being delivered, and counts the grace from delivery", async () => {
    const host = await setup();
    const run = await host.create("origin", "Review code.", { timeout: 600 });
    setRun(host, run.id, { deadline: 1 });
    let deliver!: () => void;
    host.harness.inspection.sdk.stub(
      "threads.send",
      () => new Promise(resolve => (deliver = () => resolve({} as never))) as never,
    );
    const service = host.harness.behavior.runService("reconcile");
    await new Promise(resolve => setTimeout(resolve, 40));
    const [during] = (await host.list()).runs;
    expect(during).toMatchObject({ status: "winding-down" });
    const attemptedGrace = during!.graceDeadline!;
    await new Promise(resolve => setTimeout(resolve, 30));
    deliver();
    service.controller.abort();
    await service.done;
    expect((await host.list()).runs[0]!.graceDeadline).toBeGreaterThan(attemptedGrace);
  });

  it("settles a worker that wraps up within the grace period as timed out, keeping its report", async () => {
    const host = await setup();
    const run = await host.create("origin", "Review code.", { timeout: 600 });
    setRun(host, run.id, { deadline: 1 });
    await reconcileOnce(host);
    host.setOutput("Done: A. Remaining: B.");
    host.threads.get(run.threadId)!.status = "idle";
    await reconcileOnce(host);
    const [settled] = (await host.list()).runs;
    expect(settled).toMatchObject({ status: "timed-out", output: "Done: A. Remaining: B." });
    expect(settled!.error).toContain("incomplete");
    const report = sentTo(host, "origin").at(-1)!.input[0]!.text;
    expect(report).toContain("timed-out");
    expect(report).toContain(`subagent_resume({ id: "${run.id}"`);
  });

  it("settles a worker that declares the task complete during its wrap-up as completed", async () => {
    const host = await setup();
    const run = await host.create("origin", "Review code.", { timeout: 600 });
    setRun(host, run.id, { deadline: 1 });
    await reconcileOnce(host);
    expect(sentTo(host, run.threadId)[0]!.input[0]!.text).toContain("Begin your reply with COMPLETE");
    host.setOutput("**COMPLETE**\nEverything is reviewed.");
    host.threads.get(run.threadId)!.status = "idle";
    await reconcileOnce(host);
    expect((await host.list()).runs[0]).toMatchObject({ status: "completed", error: null });
  });

  it("settles a worker that reports INCOMPLETE during its wrap-up as timed out", async () => {
    const host = await setup();
    const run = await host.create("origin", "Review code.", { timeout: 600 });
    setRun(host, run.id, { deadline: 1 });
    await reconcileOnce(host);
    host.setOutput("INCOMPLETE\nTwo files remain.");
    host.threads.get(run.threadId)!.status = "idle";
    await reconcileOnce(host);
    expect((await host.list()).runs[0]).toMatchObject({ status: "timed-out" });
  });

  it("counts a worker that finishes on its own at the deadline as completed", async () => {
    const host = await setup();
    const run = await host.create("origin", "Review code.", { timeout: 600 });
    setRun(host, run.id, { deadline: 1 });
    host.threads.get(run.threadId)!.status = "idle";
    await reconcileOnce(host);
    expect((await host.list()).runs[0]).toMatchObject({ status: "completed" });
  });

  it("stops a worker that ignores the wrap-up order once its grace period ends", async () => {
    const host = await setup();
    const run = await host.create("origin", "Review code.", { timeout: 600 });
    setRun(host, run.id, { deadline: 1 });
    await reconcileOnce(host);
    setRun(host, run.id, { graceDeadline: 1 });
    await reconcileOnce(host);
    expect((await host.list()).runs[0]).toMatchObject({ status: "timed-out", output: "Findings" });
    expect((await host.list()).runs[0]!.error).toContain("did not wrap up");
    expect(host.harness.inspection.sdk.callsTo("threads.stop").length).toBeGreaterThan(0);
  });

  it("falls back to a hard stop when the wrap-up order cannot be delivered", async () => {
    const host = await setup();
    const run = await host.create("origin", "Review code.", { timeout: 600 });
    setRun(host, run.id, { deadline: 1 });
    host.harness.inspection.sdk.stub("threads.send", async () => {
      throw new Error("offline");
    });
    await reconcileOnce(host);
    expect((await host.list()).runs[0]).toMatchObject({ status: "timed-out", output: "Findings" });
    expect(host.harness.inspection.sdk.callsTo("threads.stop").length).toBeGreaterThan(0);
  });

  it("stops at the deadline when the run has no time to wrap up", async () => {
    const host = await setup();
    const run = await host.create();
    setRun(host, run.id, { deadline: 1, timeoutMs: null });
    await reconcileOnce(host);
    expect((await host.list()).runs[0]).toMatchObject({ status: "timed-out", output: "Findings" });
  });

  it("sends time-check notices as a long run's deadline nears, one message for all that fell due", async () => {
    const host = await setup();
    const run = await host.create("origin", "Review code.", { timeout: 86400 });
    const [first, second, third] = (await host.list()).runs[0]!.notices;
    expect(third).toBeGreaterThan(second!);
    expect(second).toBeGreaterThan(first!);
    setRun(host, run.id, { notices: [1, 2, Date.now() + 3_600_000] });
    await reconcileOnce(host);
    const notices = sentTo(host, run.threadId);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.input[0]!.text).toContain("Time check");
    expect((await host.list()).runs[0]!.notices).toHaveLength(1);
    expect((await host.list()).runs[0]).toMatchObject({ status: "running" });
  });

  describe("resume", () => {
    async function timedOut(host: Awaited<ReturnType<typeof setup>>, options: Record<string, unknown> = {}) {
      const run = await host.create("origin", "Review code.", options);
      await host.harness.behavior.callAgentTool("subagent_kill", { id: run.id }, { threadId: "origin" });
      setRun(host, run.id, { status: "timed-out" });
      return run;
    }
    const resume = (host: Awaited<ReturnType<typeof setup>>, args: Record<string, unknown>, threadId = "origin") =>
      host.harness.behavior.callAgentTool("subagent_resume", args, { threadId });

    it("continues a timed-out worker in its session with a fresh budget", async () => {
      const host = await setup();
      const run = await timedOut(host);
      const result = JSON.parse((await resume(host, { id: run.id })) as string);
      expect(result).toMatchObject({ status: "running", resumeCount: 1, threadId: run.threadId });
      expect(result.deadline).toBeGreaterThan(Date.now());
      expect(host.harness.inspection.sdk.callsTo("threads.unarchive")).toHaveLength(1);
      const message = sentTo(host, run.threadId).at(-1)!;
      expect(message.mode).toBe("auto");
      expect(message.input[0]!.text).toContain("continue the task where you left off");
      expect((await host.list()).runs[0]).toMatchObject({ status: "running", error: null, resumeCount: 1 });
    });

    it("steers the resumed worker with the caller's message and a custom timeout", async () => {
      const host = await setup();
      const run = await timedOut(host);
      await resume(host, { id: run.id, message: "Skip the tests; finish the docs.", timeout: 300 });
      expect(sentTo(host, run.threadId).at(-1)!.input[0]!.text).toContain("Skip the tests; finish the docs.");
      expect((await host.list()).runs[0]).toMatchObject({ timeoutMs: 300_000 });
    });

    it("resumes a killed worker and settles it again on completion", async () => {
      const host = await setup();
      const run = await host.create();
      await host.harness.behavior.callAgentTool("subagent_kill", { id: run.id }, { threadId: "origin" });
      await resume(host, { id: run.id });
      host.threads.get(run.threadId)!.status = "idle";
      await reconcileOnce(host);
      expect((await host.list()).runs[0]).toMatchObject({ status: "completed", resumeCount: 1 });
    });

    it("continues a failed worker and a completed worker given new instructions", async () => {
      const host = await setup();
      const failed = await timedOut(host);
      setRun(host, failed.id, { status: "failed", error: "provider error" });
      await resume(host, { id: failed.id });
      expect(sentTo(host, failed.threadId).at(-1)!.input[0]!.text).toContain("ended in a failure");
      const done = await host.create();
      host.threads.get(done.threadId)!.status = "idle";
      await reconcileOnce(host);
      await expect(resume(host, { id: done.id })).rejects.toThrow(/needs a message/);
      await resume(host, { id: done.id, message: "Now review the tests too." });
      const message = sentTo(host, done.threadId).at(-1)!.input[0]!.text;
      expect(message).toContain("finished your task earlier");
      expect(message).toContain("Now review the tests too.");
      expect((await host.list()).runs.find(run => run.id === done.id)).toMatchObject({
        status: "running",
        resumeCount: 1,
      });
    });

    it("rejects runs that are still working, detached, or owned by another thread", async () => {
      const host = await setup();
      const running = await host.create();
      await expect(resume(host, { id: running.id })).rejects.toThrow(/still working/);
      const stopped = await timedOut(host);
      await expect(resume(host, { id: stopped.id }, "stranger")).rejects.toThrow(/another thread/);
      await host.harness.behavior.callRpc("detach", { id: stopped.id });
      await expect(resume(host, { id: stopped.id })).rejects.toThrow(/detached/);
    });

    it("queues resume at capacity and rejects a deleted worker", async () => {
      const host = await setup({ maxConcurrent: 1 });
      const run = await timedOut(host);
      const blocker = await host.create();
      const queuedResume = JSON.parse((await resume(host, { id: run.id })) as string);
      expect(queuedResume).toMatchObject({
        id: run.id,
        status: "queued",
        threadId: run.threadId,
        deadline: null,
        queuePosition: 1,
      });
      expect(host.harness.inspection.sdk.callsTo("threads.unarchive")).toHaveLength(0);
      const sendsBefore = sentTo(host, run.threadId!).length;

      host.threads.get(blocker.threadId!)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(blocker.threadId!)!,
        lastAssistantText: "Blocker done.",
      });
      await new Promise(resolve => setTimeout(resolve, 25));

      expect(host.harness.inspection.sdk.callsTo("threads.unarchive")).toHaveLength(1);
      expect(sentTo(host, run.threadId!).length).toBe(sendsBefore + 1);
      expect((await host.list()).runs.find(r => r.id === run.id)).toMatchObject({
        status: "running",
        resumeCount: 1,
      });

      const other = await setup();
      const gone = await timedOut(other);
      other.threads.get(gone.threadId!)!.deletedAt = 1;
      await expect(resume(other, { id: gone.id })).rejects.toThrow(/deleted/);
    });

    it("leaves the run timed out and released when the worker cannot be messaged", async () => {
      const host = await setup();
      const run = await timedOut(host);
      host.harness.inspection.sdk.stub("threads.send", async () => {
        throw new Error("offline");
      });
      await expect(resume(host, { id: run.id })).rejects.toThrow("offline");
      expect((await host.list()).runs[0]).toMatchObject({ status: "timed-out", resumeCount: 0 });
      expect(host.harness.inspection.sdk.callsTo("threads.archive").length).toBeGreaterThan(1);
    });
  });

  it("reattaches a spawned worker after a crash before its ID was saved", async () => {
    const host = await setup();
    const run = await host.create();
    host.bb.storage
      .database()
      .prepare("UPDATE runs SET data = json_set(data, '$.threadId', NULL, '$.status', 'starting') WHERE id = ?")
      .run(run.id);
    host.harness.inspection.sdk.stub("threads.list", async () => [host.threads.get(run.threadId)!]);
    host.harness.inspection.sdk.stub("threads.getPluginMetadata", async () => ({ runId: run.id }));
    const service = host.harness.behavior.runService("reconcile");
    await new Promise(resolve => setTimeout(resolve, 20));
    service.controller.abort();
    await service.done;
    expect((await host.list()).runs[0]).toMatchObject({ threadId: run.threadId, status: "running" });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
  });

  it("offers minimal schema-defined tools without origin instructions and adds final-message reminder to workers", async () => {
    const host = await setup();
    const originConfig = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: "origin" } }),
    );
    expect(originConfig.tools.map(tool => tool.name)).toEqual([
      "subagent_create",
      "subagent_batch",
      "subagent_status",
      "subagent_kill",
      "subagent_resume",
    ]);
    expect(originConfig.skills).toEqual([]);
    expect(originConfig.instructions).toBeFalsy();

    const worker = await host.create();
    const workerConfig = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: worker.threadId } }),
    );
    expect(workerConfig.instructions).toContain("Make your complete report your last message");
  });

  it("serves active roots for sidebar row glyphs over the plugin http route", async () => {
    const host = await setup();
    const first = await host.create();
    await host.harness.behavior.callRpc("detach", { id: first.id });
    await host.create();
    const response = await host.harness.behavior.fetchHttp("GET", "/active-rows");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ roots: [{ threadId: "origin", working: 1 }] });
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  it("imports only public SDK surfaces", () => {
    const scan = experimental_scanPublicSdkOnly(import.meta.dirname, {
      allow: [
        /^vitest$/,
        /^@testing-library\/react$/,
        /^react$/,
        /^@radix-ui\/react-slot$/,
        /^@radix-ui\/react-scroll-area$/,
        /^@radix-ui\/react-separator$/,
        /^@radix-ui\/react-tooltip$/,
        /^class-variance-authority$/,
        /^clsx$/,
        /^tailwind-merge$/,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  describe("queued concurrency", () => {
    it("atomically queues concurrent creates even when model catalog lookup awaits", async () => {
      const host = await setup({ maxConcurrent: 2 });
      host.harness.inspection.sdk.stub("providers.models", async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
        return {
          modelLoadError: null,
          models: [catalogModel("claude-opus-4-6", ["low", "medium", "high", "xhigh"])],
          selectedOnlyModels: [],
        } as never;
      });
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => host.create("origin", `Task ${i}`, { reasoningLevel: "high" })),
      );
      expect(results.filter(r => r.status === "running")).toHaveLength(2);
      expect(results.filter(r => r.status === "queued")).toHaveLength(4);
      expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
    });

    it("drains oldest queued run when a slot frees and starts its timeout clock at admission", async () => {
      const host = await setup({ maxConcurrent: 1 });
      const first = await host.create("origin", "First task", { timeout: 600 });
      const second = await host.create("origin", "Second task", { timeout: 600 });
      const third = await host.create("origin", "Third task", { timeout: 600 });
      expect(second).toMatchObject({ status: "queued", threadId: null, queuePosition: 1 });
      expect(third).toMatchObject({ status: "queued", threadId: null, queuePosition: 2 });

      const storedSecondBefore = (await host.list()).runs.find(r => r.id === second.id)!;
      expect(storedSecondBefore.deadline).toBeNull();
      expect(storedSecondBefore.timeoutMs).toBe(600_000);

      const beforeDrain = Date.now();
      host.threads.get(first.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(first.threadId)!,
        lastAssistantText: "First done.",
      });
      await new Promise(resolve => setTimeout(resolve, 30));

      const runs = (await host.list()).runs;
      const storedSecond = runs.find(r => r.id === second.id)!;
      const storedThird = runs.find(r => r.id === third.id)!;
      expect(storedSecond.status).toBe("running");
      expect(storedSecond.threadId).toBe("child-2");
      expect(storedSecond.deadline).toBeGreaterThanOrEqual(beforeDrain + 600_000 - 100);
      expect(storedThird.status).toBe("queued");
    });

    it("kills queued new runs cleanly, restores queued resumes on kill, and resumes runs killed while queued", async () => {
      const host = await setup({ maxConcurrent: 1 });
      const running = await host.create("origin", "Blocker");
      const q1 = await host.create("origin", "Queued 1");
      const q2 = await host.create("origin", "Queued 2");

      const killed = JSON.parse(
        (await host.harness.behavior.callAgentTool(
          "subagent_kill",
          { id: q1.id, reason: "No longer needed" },
          { threadId: "origin" },
        )) as string,
      );
      expect(killed).toMatchObject({ status: "killed", threadId: null, error: "No longer needed" });
      expect(host.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);

      // Re-queuing a run killed before it started works via subagent_resume
      const requeued = JSON.parse(
        (await host.harness.behavior.callAgentTool(
          "subagent_resume",
          { id: q1.id, message: "Focus on auth." },
          { threadId: "origin" },
        )) as string,
      );
      expect(requeued).toMatchObject({ id: q1.id, status: "queued", threadId: null });

      // Kill blocker to settle it, then create another blocker and queue a resume of it, then cancel that queued resume
      await host.harness.behavior.callAgentTool("subagent_kill", { id: q2.id }, { threadId: "origin" });
      await host.harness.behavior.callAgentTool("subagent_kill", { id: q1.id }, { threadId: "origin" });
      await host.harness.behavior.callAgentTool("subagent_kill", { id: running.id }, { threadId: "origin" });
      setRun(host, running.id, { status: "timed-out", output: "Partial report" });
      await host.create("origin", "Second blocker");
      const qResume = JSON.parse(
        (await host.harness.behavior.callAgentTool("subagent_resume", { id: running.id }, { threadId: "origin" })) as string,
      );
      expect(qResume).toMatchObject({ status: "queued" });

      const cancelledResume = JSON.parse(
        (await host.harness.behavior.callAgentTool("subagent_kill", { id: running.id }, { threadId: "origin" })) as string,
      );
      expect(cancelledResume).toMatchObject({ status: "timed-out", output: "Partial report" });
    });

    it("drains when maxConcurrent is raised and after plugin reload", async () => {
      const host = await setup({ maxConcurrent: 1 });
      const first = await host.create("origin", "Run 1");
      const second = await host.create("origin", "Run 2");
      expect(second.status).toBe("queued");

      host.harness.behavior.setSettings({ maxConcurrent: 2 });
      await new Promise(resolve => setTimeout(resolve, 25));
      expect((await host.list()).runs.find(r => r.id === second.id)!.status).toBe("running");

      const third = await host.create("origin", "Run 3");
      expect(third.status).toBe("queued");

      const reloaded = await host.harness.lifecycle.reload(plugin);
      host.threads.get(first.threadId)!.status = "idle";
      const rec = reloaded.harness.behavior.runService("reconcile");
      await new Promise(resolve => setTimeout(resolve, 30));
      rec.controller.abort();
      await rec.done;
      const runsAfter = ((await reloaded.harness.behavior.callRpc("list", { threadId: "origin" })) as { runs: Run[] }).runs;
      expect(runsAfter.find(r => r.id === third.id)!.status).toBe("running");
      await reloaded.harness.lifecycle.dispose();
    });

    it("re-queues orphaned starting runs up to 3 attempts then fails", async () => {
      const host = await setup({ maxConcurrent: 1 });
      const run = await host.create("origin", "Orphan");
      host.harness.inspection.sdk.stub("threads.list", async () => []);
      host.harness.inspection.sdk.stub("threads.spawn", async () => {
        throw new Error("spawn halted");
      });
      setRun(host, run.id, { threadId: null, status: "starting", spawnAttempts: 3 });
      await reconcileOnce(host);
      expect((await host.list()).runs[0]).toMatchObject({
        status: "failed",
        error: "Interrupted before the worker thread was attached.",
      });
    });

    it("breaks nested deadlocks up to cap + maxDepth - 1 and cancels queued children when parent settles", async () => {
      const host = await setup({ maxConcurrent: 1, maxDepth: 2 });
      const parent = await host.create("origin", "Parent");
      // Parent holds the sole slot; its depth-2 child triggers the deadlock breaker.
      const child1 = await host.create(parent.threadId, "Child 1");
      expect(child1.status).toBe("running");
      // Second child cannot exceed cap + maxDepth - 1 = 2, so it queues.
      const child2 = await host.create(parent.threadId, "Child 2");
      expect(child2.status).toBe("queued");

      // Settling parent cancels its still-queued child and mentions it in parent's completion report.
      host.threads.get(parent.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(parent.threadId)!,
        lastAssistantText: "Parent finished.",
      });
      await new Promise(resolve => setTimeout(resolve, 25));

      const runs = (await host.list()).runs;
      expect(runs.find(r => r.id === child2.id)!.status).toBe("killed");
      const parentNotice = sentTo(host, "origin").at(-1)!.input[0]!.text;
      expect(parentNotice).toContain("1 queued subagent it created was cancelled");
    });

    it("defers the clock while BB holds a pending spawn or queued resume", async () => {
      const host = await setup({ maxConcurrent: 2 });
      let spawnCount = 0;
      host.harness.inspection.sdk.stub("threads.spawn", async (args: { projectId: string; providerId?: string }) => {
        const thread = makeThreadResponse({
          id: `pending-${++spawnCount}`,
          projectId: args.projectId,
          environmentId: "environment",
          providerId: args.providerId ?? "pi",
          status: "pending",
          visibility: "hidden",
        });
        host.threads.set(thread.id, thread);
        return thread;
      });
      const run = await host.create("origin", "Held by BB", { timeout: 600 });
      expect(run.status).toBe("starting");
      expect((await host.list()).runs[0]!.deadline).toBeNull();

      host.threads.get(run.threadId)!.status = "active";
      await host.harness.behavior.emitThreadEvent("message.dispatched", {
        entry: { id: "q-1", threadId: run.threadId } as never,
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      const started = (await host.list()).runs[0]!;
      expect(started.status).toBe("running");
      expect(started.deadline).toBeGreaterThan(Date.now());

      // Now test a BB-queued resume (delivery: "queued") not falsely settling while idle
      await host.harness.behavior.callAgentTool("subagent_kill", { id: run.id }, { threadId: "origin" });
      host.threads.get(run.threadId)!.status = "idle";
      host.threads.get(run.threadId)!.queuedMessageCount = 1;
      host.queuedMessages.set(run.threadId, [{ id: "qm-1", threadId: run.threadId, state: "waiting", originPluginId: null }]);
      host.harness.inspection.sdk.stub("threads.send", async () => ({
        delivery: "queued",
        ok: true,
        queuedMessage: { id: "qm-1" },
      }) as never);

      const resumed = JSON.parse(
        (await host.harness.behavior.callAgentTool("subagent_resume", { id: run.id }, { threadId: "origin" })) as string,
      );
      expect(resumed.status).toBe("starting");
      await reconcileOnce(host);
      expect((await host.list()).runs[0]!.status).toBe("starting");
    });

    it("rejects the 65th queued run and notifies on background launch failure", async () => {
      const host = await setup({ maxConcurrent: 1 });
      const blocker = await host.create("origin", "Blocker");
      for (let i = 0; i < 64; i++) {
        const queued = await host.create("origin", `Queued ${i}`);
        expect(queued.status).toBe("queued");
      }
      await expect(host.create("origin", "Queued 65")).rejects.toThrow(/queue for this thread is full/i);

      // Next background spawn fails -> notifies owner
      let failOnce = true;
      host.harness.inspection.sdk.stub("threads.spawn", async (args: { projectId: string; providerId?: string }) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("boom on spawn");
        }
        const thread = makeThreadResponse({
          id: "child-recovered",
          projectId: args.projectId,
          environmentId: "environment",
          providerId: args.providerId ?? "pi",
          status: "active",
          visibility: "hidden",
        });
        host.threads.set(thread.id, thread);
        return thread;
      });
      host.threads.get(blocker.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(blocker.threadId)!,
        lastAssistantText: "Done.",
      });
      await new Promise(resolve => setTimeout(resolve, 40));
      const notices = sentTo(host, "origin").map(m => m.input[0]!.text);
      expect(notices.some(text => text.includes("failed to start") && text.includes("boom on spawn"))).toBe(true);
    });
  });

  describe("turn-level output extraction and continuations", () => {
    it("recovers a 20 KB report before a trailing WorkstreamsRecap stub and keeps Workstreams envelope exact", async () => {
      const host = await setup();
      const run = await host.create("origin", "Review sidebar PR.");
      const report = `:::reply\n# Clean-room review\n${"Detailed analysis of sidebar spacing and grouping logic.\n".repeat(350)}:::`;
      host.pushEvent(run.threadId, "t1", "turn/started", {});
      host.pushEvent(run.threadId, "t1", "item/completed", { item: { type: "agentMessage", text: report } });
      host.pushEvent(run.threadId, "t1", "item/completed", { item: { type: "toolCall", tool: "WorkstreamsRecap" } });
      host.pushEvent(run.threadId, "t1", "item/completed", {
        item: { type: "agentMessage", text: "Review delivered above. No files were modified." },
      });
      host.pushEvent(run.threadId, "t1", "turn/completed", { status: "completed" });
      host.setOutput("Review delivered above. No files were modified.", run.threadId);

      host.threads.get(run.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(run.threadId)!,
        lastAssistantText: "Review delivered above. No files were modified.",
      });
      await new Promise(resolve => setTimeout(resolve, 20));

      const stored = (await host.list()).runs[0]!;
      expect(stored.status).toBe("completed");
      expect(stored.output).toBe(report);
      expect(stored.outputCheck).toMatchObject({ source: "recovered", final: "stub", truncated: false });
      expect(stored.outputWarning).toBeNull();

      const delivered = sentTo(host, "origin").at(-1)!.input[0]!.text;
      const header = /^Subagent ("(?:[^"\\]|\\.)*") \(([0-9a-f-]{36})\) completed\./.exec(delivered);
      const footer = /\nFull transcript: @thread:([a-z0-9_-]+)$/.exec(delivered.trimEnd());
      expect(header).toBeTruthy();
      expect(footer).toBeTruthy();
      const sep = delivered.indexOf("\n", header![0].length);
      expect(delivered.slice(sep + 1, footer!.index)).toBe(stored.output);
    });

    it("requests one automatic restatement on a garbled final with no report, then warns if still garbled", async () => {
      const host = await setup();
      const run = await host.create("origin", "Audit hooks.");
      host.pushEvent(run.threadId, "t1", "turn/started", {});
      host.pushEvent(run.threadId, "t1", "item/completed", { item: { type: "agentMessage", text: "揿" } });
      host.pushEvent(run.threadId, "t1", "turn/completed", { status: "completed" });

      host.threads.get(run.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(run.threadId)!,
        lastAssistantText: "揿",
      });
      await new Promise(resolve => setTimeout(resolve, 20));

      // Still running, asked once to restate
      expect((await host.list()).runs[0]).toMatchObject({ status: "running", restatementRequested: true });
      expect(sentTo(host, run.threadId).at(-1)!.input[0]!.text).toContain("empty or unreadable");

      // Second idle still garbled -> settles with header Warning:
      host.pushEvent(run.threadId, "t2", "turn/started", {});
      host.pushEvent(run.threadId, "t2", "item/completed", { item: { type: "agentMessage", text: "的模型输出结束。" } });
      host.pushEvent(run.threadId, "t2", "turn/completed", { status: "completed" });
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(run.threadId)!,
        lastAssistantText: "的模型输出结束。",
      });
      await new Promise(resolve => setTimeout(resolve, 20));

      const settled = (await host.list()).runs[0]!;
      expect(settled.status).toBe("completed");
      expect(settled.outputWarning).toContain("garbled reply");
      const delivered = sentTo(host, "origin").at(-1)!.input[0]!.text;
      expect(delivered.split("\n")[0]).toContain("Warning:");
    });

    it("defers settlement on environment_directory_update until the next turn completes or grace lapses", async () => {
      const host = await setup();
      const run = await host.create("origin", "Review checkout.");
      host.pushEvent(run.threadId, "t1", "turn/started", {});
      host.pushEvent(run.threadId, "t1", "system/operation", {
        operation: "environment_directory_update",
        status: "completed",
        metadata: { nextEnvironmentId: "environment", nextPath: "/tmp/review-checkout" },
      });
      host.pushEvent(run.threadId, "t1", "item/completed", {
        item: { type: "agentMessage", text: "Continuing in /tmp/review-checkout." },
      });
      host.pushEvent(run.threadId, "t1", "turn/completed", { status: "completed" });

      host.threads.get(run.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(run.threadId)!,
        lastAssistantText: "Continuing in /tmp/review-checkout.",
      });
      await new Promise(resolve => setTimeout(resolve, 20));

      // Not settled or archived!
      expect((await host.list()).runs[0]).toMatchObject({
        status: "running",
        continuation: { reason: "environment-directory", turnId: "t1", detail: "/tmp/review-checkout" },
      });
      expect(host.harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);

      // Reconcile also honors the continuation
      await reconcileOnce(host);
      expect((await host.list()).runs[0]!.status).toBe("running");

      // Next turn runs and finishes
      host.threads.get(run.threadId)!.status = "active";
      await host.harness.behavior.emitThreadEvent("thread.active", { thread: host.threads.get(run.threadId)! });
      await new Promise(resolve => setTimeout(resolve, 15));
      expect((await host.list()).runs[0]!.continuation).toBeNull();

      host.pushEvent(run.threadId, "t2", "turn/started", {});
      host.pushEvent(run.threadId, "t2", "item/completed", {
        item: { type: "agentMessage", text: "Completed full review in /tmp/review-checkout with zero findings." },
      });
      host.pushEvent(run.threadId, "t2", "turn/completed", { status: "completed" });
      host.threads.get(run.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(run.threadId)!,
        lastAssistantText: "Completed full review in /tmp/review-checkout with zero findings.",
      });
      await new Promise(resolve => setTimeout(resolve, 20));

      expect((await host.list()).runs[0]).toMatchObject({
        status: "completed",
        output: "Completed full review in /tmp/review-checkout with zero findings.",
      });
    });

    it("settles with a warning when an environment_directory_update continuation lapses past 60s", async () => {
      const host = await setup();
      const run = await host.create("origin", "Review checkout.");
      host.pushEvent(run.threadId, "t1", "turn/started", {});
      host.pushEvent(run.threadId, "t1", "system/operation", {
        operation: "environment_directory_update",
        status: "completed",
        metadata: { nextEnvironmentId: "environment", nextPath: "/tmp/review-checkout" },
      });
      host.pushEvent(run.threadId, "t1", "item/completed", {
        item: { type: "agentMessage", text: "Moving to /tmp/review-checkout." },
      });
      host.pushEvent(run.threadId, "t1", "turn/completed", { status: "completed" });

      host.threads.get(run.threadId)!.status = "idle";
      await reconcileOnce(host);
      expect((await host.list()).runs[0]!.status).toBe("running");

      setRun(host, run.id, {
        continuation: { reason: "environment-directory", turnId: "t1", detail: "/tmp/review-checkout", since: 1 },
      });
      await reconcileOnce(host);
      const settled = (await host.list()).runs[0]!;
      expect(settled.status).toBe("completed");
      expect(settled.outputWarning).toContain("never started");
    });

    it("defers settlement for queued rows from other plugins and non-housekeeping subagent rows, while ignoring timeout steers", async () => {
      const host = await setup();
      const run = await host.create("origin", "Audit.");
      host.pushEvent(run.threadId, "t1", "turn/started", {});
      host.pushEvent(run.threadId, "t1", "item/completed", { item: { type: "agentMessage", text: "Done part 1." } });
      host.pushEvent(run.threadId, "t1", "turn/completed", { status: "completed" });

      host.threads.get(run.threadId)!.status = "idle";
      host.threads.get(run.threadId)!.queuedMessageCount = 1;
      host.queuedMessages.set(run.threadId, [{ id: "q-other", state: "queued", originPluginId: "other-plugin", sendAt: null }]);
      await reconcileOnce(host);
      expect((await host.list()).runs[0]!.status).toBe("running");

      // A child completion delivery from this plugin also defers settlement
      host.queuedMessages.set(run.threadId, [
        {
          id: "q-child-report",
          state: "queued",
          originPluginId: "subagents",
          sendAt: null,
          content: [{ type: "text", text: 'Subagent "Child" (uuid) completed.\nReport.' }],
        },
      ]);
      await reconcileOnce(host);
      expect((await host.list()).runs[0]!.status).toBe("running");

      // Only our own timeout housekeeping steer -> settles immediately
      host.queuedMessages.set(run.threadId, [
        {
          id: "q-housekeeping",
          state: "queued",
          originPluginId: "subagents",
          sendAt: null,
          content: [{ type: "text", text: "Time check: about 5 minutes remain of your 30-minute budget." }],
        },
      ]);
      await reconcileOnce(host);
      expect((await host.list()).runs[0]!.status).toBe("completed");
    });

    it("truncates reports over 32,000 chars with head, tail, and marker and isolates earlier dispatches via sinceSeq", async () => {
      const host = await setup();
      const run = await host.create("origin", "Big review.");
      const bigReport = `:::reply\n${Array.from({ length: 1000 }, (_, i) => `Line ${i}: ${"a".repeat(36)}`).join("\n")}\n:::`;
      host.pushEvent(run.threadId, "t1", "turn/started", {});
      host.pushEvent(run.threadId, "t1", "item/completed", { item: { type: "agentMessage", text: bigReport } });
      host.pushEvent(run.threadId, "t1", "turn/completed", { status: "completed" });

      host.threads.get(run.threadId)!.status = "idle";
      await reconcileOnce(host);
      const firstSettled = (await host.list()).runs[0]!;
      expect(firstSettled.outputCheck).toMatchObject({ truncated: true, originalLength: bigReport.length });
      expect(firstSettled.output).toContain("characters omitted");
      expect(firstSettled.output.endsWith(":::")).toBe(true);

      // Resume records sinceSeq so a garbled turn-2 does NOT recover turn-1's old report
      await host.harness.behavior.callAgentTool(
        "subagent_resume",
        { id: run.id, message: "Check tests too." },
        { threadId: "origin" },
      );
      setRun(host, run.id, { restatementRequested: true });
      host.pushEvent(run.threadId, "t2", "turn/started", {});
      host.pushEvent(run.threadId, "t2", "item/completed", { item: { type: "agentMessage", text: "揿" } });
      host.pushEvent(run.threadId, "t2", "turn/completed", { status: "completed" });
      host.threads.get(run.threadId)!.status = "idle";
      await reconcileOnce(host);

      const secondSettled = (await host.list()).runs[0]!;
      expect(secondSettled.outputCheck).toMatchObject({ source: "none", final: "garbled" });
      expect(secondSettled.output).toBe("揿");
    });
  });

  describe("summary throttling", () => {
    it("ignores experimental_thread.events for non-subagent threads", async () => {
      const calls: string[] = [];
      const host = await setup({}, async ({ excerpt }) => {
        calls.push(excerpt);
        return excerpt;
      });
      await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: host.threads.get("origin")!,
        sequence: 1,
      });
      await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: makeThreadResponse({ id: "stranger-thread", projectId: "project", status: "active" }),
        sequence: 2,
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(host.harness.inspection.sdk.callsTo("threads.output")).toHaveLength(0);
      expect(calls).toEqual([]);
    });

    it("throttles rapid event bursts and captures the final trailing state", async () => {
      const calls: string[] = [];
      const host = await setup(
        {},
        {
          summaryMinIntervalMs: 50,
          summarizer: async ({ excerpt }) => {
            calls.push(excerpt);
            return `S: ${excerpt}`;
          },
        },
      );
      const run = await host.create("origin", "Audit routes.");
      for (let i = 1; i <= 5; i++) {
        host.setOutput(`Progress ${i}`, run.threadId);
        await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
          thread: host.threads.get(run.threadId)!,
          sequence: i,
        });
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(calls.length).toBeLessThanOrEqual(2);
      expect((await host.list()).runs[0]!.statusSummary).toBe("S: Progress 5");
    });

    it("does not block kill or settle behind a slow summary and drops late stale commits", async () => {
      let releaseSummary!: (value: string) => void;
      const host = await setup({}, async ({ excerpt }) => {
        if (excerpt === "In-flight draft") {
          return new Promise<string>(resolve => {
            releaseSummary = resolve;
          });
        }
        return `Final: ${excerpt}`;
      });
      const run = await host.create("origin", "Slow summary.");
      host.setOutput("In-flight draft", run.threadId);
      await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: host.threads.get(run.threadId)!,
        sequence: 1,
      });
      await new Promise(resolve => setTimeout(resolve, 15));

      host.setOutput("Stopped partial work", run.threadId);
      const killed = JSON.parse(
        (await host.harness.behavior.callAgentTool("subagent_kill", { id: run.id }, { threadId: "origin" })) as string,
      );
      expect(killed.status).toBe("killed");
      expect(killed.statusSummary).toBe("Final: Stopped partial work");

      releaseSummary("Stale summary");
      await new Promise(resolve => setTimeout(resolve, 15));
      expect((await host.list()).runs[0]!.statusSummary).toBe("Final: Stopped partial work");
    });

    it("skips reconcile summarization when unchanged and still summarizes tail changes past 32,000 chars", async () => {
      const calls: string[] = [];
      const host = await setup(
        {},
        {
          summaryMinIntervalMs: 10,
          summarizer: async ({ excerpt }) => {
            calls.push(excerpt);
            return `Tail: ${excerpt.slice(-8)}`;
          },
        },
      );
      const run = await host.create("origin", "Long output.");
      const prefix = "x".repeat(35_000);
      host.setOutput(`${prefix}PART-ONE`, run.threadId);
      await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: host.threads.get(run.threadId)!,
        sequence: 1,
      });
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(calls).toHaveLength(1);

      // Reconcile with unchanged output does not call summarizer again
      setRun(host, run.id, { summaryUpdatedAt: 1 });
      await reconcileOnce(host);
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(calls).toHaveLength(1);

      // Tail change past 32,000 chars triggers a new summary
      host.setOutput(`${prefix}PART-TWO`, run.threadId);
      await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: host.threads.get(run.threadId)!,
        sequence: 2,
      });
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(calls).toHaveLength(2);
      expect((await host.list()).runs[0]!.statusSummary).toBe("Tail: PART-TWO");
    });
  });

  describe("review hardening regressions", () => {
    it("B1: never replays an ambiguous mid-send resume after crash and adopts a delivered resumed turn cleanly", async () => {
      const host = await setup();
      const run = await host.create("origin", "Resume crash check.");
      await host.harness.behavior.callAgentTool("subagent_kill", { id: run.id }, { threadId: "origin" });

      // Case 1: unarchived & idle with no turn started after baselineSeq -> fail ambiguously, do NOT re-send
      host.threads.get(run.threadId)!.archivedAt = null;
      host.threads.get(run.threadId)!.status = "idle";
      setRun(host, run.id, {
        status: "starting",
        error: "prior error",
        outputWarning: "prior warning",
        restatementRequested: true,
        pendingResume: { previous: "killed", message: "Apply patch.", baselineSeq: 5, phase: "sending" },
      });
      const sendsBefore = sentTo(host, run.threadId).length;
      await reconcileOnce(host);
      expect(sentTo(host, run.threadId).length).toBe(sendsBefore);
      expect((await host.list()).runs[0]).toMatchObject({
        status: "failed",
        error: expect.stringContaining("Interrupted while delivering resume"),
      });

      // Case 2: active worker with pendingResume.phase === "sending" -> installs baselineSeq and clears old error/warning/restatement
      host.threads.get(run.threadId)!.archivedAt = null;
      host.threads.get(run.threadId)!.status = "active";
      setRun(host, run.id, {
        status: "starting",
        error: "stale error",
        outputWarning: "stale warning",
        restatementRequested: true,
        pendingResume: { previous: "failed", message: "Continue.", baselineSeq: 12, phase: "sending" },
      });
      await reconcileOnce(host);
      expect((await host.list()).runs[0]).toMatchObject({
        status: "running",
        sinceSeq: 12,
        error: null,
        outputWarning: null,
        restatementRequested: false,
        pendingResume: null,
      });
    });

    it("B2: completes an interrupted settlement on reconcile and holds the slot until queued children are cancelled", async () => {
      const host = await setup({ maxConcurrent: 1, maxDepth: 2 });
      const run = await host.create("origin", "Parent run.");
      const child = await host.create(run.threadId, "Queued grandchild.");
      // Force child into queued state to simulate a queued child during parent's interrupted settlement
      setRun(host, child.id, { status: "queued", threadId: null });
      setRun(host, run.id, {
        status: "running",
        settling: { targetStatus: "completed", error: null },
        notifications: [],
      });
      host.setOutput("Recovered settled report", run.threadId);
      const notificationsBefore = sentTo(host, "origin").length;

      await reconcileOnce(host);
      const runs = (await host.list()).runs;
      expect(runs.find(r => r.id === run.id)).toMatchObject({
        status: "completed",
        settling: null,
        output: "Recovered settled report",
      });
      expect(runs.find(r => r.id === child.id)!.status).toBe("killed");
      expect(sentTo(host, "origin").length).toBe(notificationsBefore + 1);
    });

    it("B3: handles message.cancelled and correlates exact awaitingDispatch IDs", async () => {
      const host = await setup({ maxConcurrent: 2 });
      const run = await host.create("origin", "Held worker.");
      await host.harness.behavior.callAgentTool("subagent_kill", { id: run.id }, { threadId: "origin" });
      host.threads.get(run.threadId)!.status = "idle";
      host.threads.get(run.threadId)!.queuedMessageCount = 1;
      host.queuedMessages.set(run.threadId, [
        { id: "qm-exact", threadId: run.threadId, state: "waiting", originPluginId: null },
      ]);
      host.harness.inspection.sdk.stub("threads.send", async () => ({
        delivery: "queued",
        ok: true,
        queuedMessage: { id: "qm-exact" },
      }) as never);
      await host.harness.behavior.callAgentTool("subagent_resume", { id: run.id }, { threadId: "origin" });

      // Unrelated message dispatched must NOT clear awaitingDispatch
      await host.harness.behavior.emitThreadEvent("message.dispatched", {
        entry: { id: "qm-unrelated", threadId: run.threadId } as never,
      });
      await new Promise(resolve => setTimeout(resolve, 15));
      expect((await host.list()).runs[0]).toMatchObject({ status: "starting", awaitingDispatch: "qm-exact" });

      // Idle event while awaitingDispatch is still queued must NOT settle
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(run.threadId)!,
        lastAssistantText: "Old output",
      });
      await new Promise(resolve => setTimeout(resolve, 15));
      expect((await host.list()).runs[0]!.status).toBe("starting");

      // Cancelling the exact held row settles it as killed and frees the slot
      host.queuedMessages.set(run.threadId, []);
      await host.harness.behavior.emitThreadEvent("message.cancelled", {
        entry: { id: "qm-exact", threadId: run.threadId } as never,
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect((await host.list()).runs[0]).toMatchObject({
        status: "killed",
        error: expect.stringContaining("cancelled"),
      });
    });

    it("B4: tracks queued restatements in awaitingDispatch so idle polling does not archive them", async () => {
      const host = await setup();
      const run = await host.create("origin", "Audit hooks.");
      host.pushEvent(run.threadId, "t1", "turn/started", {});
      host.pushEvent(run.threadId, "t1", "item/completed", { item: { type: "agentMessage", text: "揿" } });
      host.pushEvent(run.threadId, "t1", "turn/completed", { status: "completed" });
      host.harness.inspection.sdk.stub("threads.send", async () => {
        host.threads.get(run.threadId)!.queuedMessageCount = 1;
        host.queuedMessages.set(run.threadId, [
          { id: "qm-restate", threadId: run.threadId, state: "queued", originPluginId: "subagents" },
        ]);
        return {
          delivery: "queued",
          ok: true,
          queuedMessage: { id: "qm-restate" },
        } as never;
      });

      host.threads.get(run.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(run.threadId)!,
        lastAssistantText: "揿",
      });
      await new Promise(resolve => setTimeout(resolve, 20));

      expect((await host.list()).runs[0]).toMatchObject({
        status: "running",
        restatementRequested: true,
        awaitingDispatch: "qm-restate",
        awaitingDispatchKind: "restatement",
      });

      // Subsequent reconcile while qm-restate is queued must NOT archive the worker
      await reconcileOnce(host);
      expect((await host.list()).runs[0]!.status).toBe("running");
    });

    it("S1: settles 404 deleted workers, cancels queued runs for 404 owners, and defers on transient errors", async () => {
      const host = await setup({ maxConcurrent: 1 });
      const run = await host.create("origin", "Missing worker.");
      const err404 = Object.assign(new Error("HTTP 404: thread_not_found"), { status: 404, code: "thread_not_found" });
      host.harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
        if (threadId === run.threadId) throw err404;
        return host.threads.get(threadId)!;
      });
      await reconcileOnce(host);
      expect((await host.list()).runs[0]).toMatchObject({
        status: "failed",
        error: "Worker thread deleted.",
      });
    });

    it("S2: delivers completion to the resuming ancestor when the immediate parent is archived", async () => {
      const host = await setup({ maxConcurrent: 1, maxDepth: 2 });
      const parent = await host.create("origin", "Parent");
      const child1 = await host.create(parent.threadId, "Child 1");
      const child2 = await host.create(parent.threadId, "Child 2");
      expect(child2.status).toBe("queued");

      // Parent finishes -> archived -> child2 cancelled
      host.threads.get(parent.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(parent.threadId)!,
        lastAssistantText: "Parent done.",
      });
      await new Promise(resolve => setTimeout(resolve, 25));

      // Root (origin) resumes child2 -> ownerThreadId retargets to origin (queues behind active child1, then runs and delivers to origin)
      const resumed = JSON.parse(
        (await host.harness.behavior.callAgentTool("subagent_resume", { id: child2.id }, { threadId: "origin" })) as string,
      );
      expect(resumed.status).toBe("queued");
      const storedChild2 = (await host.list()).runs.find(r => r.id === child2.id)!;
      expect(storedChild2.ownerThreadId).toBe("origin");

      host.threads.get(child1.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(child1.threadId)!,
        lastAssistantText: "Child 1 done.",
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      const runningChild2 = (await host.list()).runs.find(r => r.id === child2.id)!;
      expect(runningChild2.status).toBe("running");
      expect(runningChild2.ownerThreadId).toBe("origin");
    });

    it("S3: retries threadless background spawn failure notifications after reload", async () => {
      const host = await setup({ maxConcurrent: 1 });
      const blocker = await host.create("origin", "Blocker");
      const queued = await host.create("origin", "Will fail spawn");
      expect(queued.status).toBe("queued");

      host.harness.inspection.sdk.stub("threads.spawn", async () => {
        throw new Error("spawn exploded");
      });
      let failSpawnNoticeOnce = true;
      host.harness.inspection.sdk.stub(
        "threads.send",
        async ({ threadId, input }: { threadId: string; input: { text?: string }[] }) => {
          const text = input[0]?.text ?? "";
          if (threadId === "origin" && text.includes("failed to start") && failSpawnNoticeOnce) {
            failSpawnNoticeOnce = false;
            throw new Error("owner temporarily unavailable");
          }
          return { delivery: "sent", ok: true } as never;
        },
      );

      host.threads.get(blocker.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(blocker.threadId)!,
        lastAssistantText: "Blocker done.",
      });
      await new Promise(resolve => setTimeout(resolve, 40));

      const failedBefore = (await host.list()).runs.find(r => r.id === queued.id)!;
      expect(failedBefore.threadId).toBeNull();
      expect(failedBefore.status).toBe("failed");
      expect(failedBefore.notifications.length).toBeGreaterThan(0);

      // Reconcile retries and drains the threadless failure notification
      await reconcileOnce(host);
      const failedAfter = (await host.list()).runs.find(r => r.id === queued.id)!;
      expect(failedAfter.notifications).toHaveLength(0);
    });

    it("S5: does not leak previous dispatch output when a resumed worker is killed before any new turn starts", async () => {
      const host = await setup();
      const run = await host.create("origin", "First dispatch.");
      host.pushEvent(run.threadId, "t1", "turn/started", {});
      host.pushEvent(run.threadId, "t1", "item/completed", { item: { type: "agentMessage", text: "Old dispatch report" } });
      host.pushEvent(run.threadId, "t1", "turn/completed", { status: "completed" });
      host.setOutput("Old dispatch report", run.threadId);
      host.threads.get(run.threadId)!.status = "idle";
      await reconcileOnce(host);
      expect((await host.list()).runs[0]!.output).toBe("Old dispatch report");

      // Resume records sinceSeq > 0; kill immediately before any new turn event is recorded
      await host.harness.behavior.callAgentTool(
        "subagent_resume",
        { id: run.id, message: "Second task." },
        { threadId: "origin" },
      );
      const killed = JSON.parse(
        (await host.harness.behavior.callAgentTool("subagent_kill", { id: run.id }, { threadId: "origin" })) as string,
      );
      expect(killed.output).toBe("");
      expect(killed.outputWarning).toContain("empty reply");
    });

    it("S11 & S13: list keeps active runs past 100 settled rows and localSummariesOnly skips external summarizer", async () => {
      let externalCalls = 0;
      const host = await setup(
        { localSummariesOnly: 1 as unknown as number },
        async () => {
          externalCalls++;
          return "External summary";
        },
      );
      // Enable localSummariesOnly boolean setting cleanly
      host.harness.behavior.setSettings({ localSummariesOnly: true });
      const active = await host.create("origin", "Active run.");
      host.setOutput("Checked 4 files locally.", active.threadId);
      await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: host.threads.get(active.threadId)!,
        sequence: 1,
      });
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(externalCalls).toBe(0);
      expect((await host.list()).runs.find(r => r.id === active.id)!.statusSummary).toBe("Checked 4 files locally.");

      // Insert 105 newer settled rows in SQLite -> active run must STILL be returned by list()
      const db = host.bb.storage.database();
      const base = (await host.list()).runs[0]!;
      for (let i = 0; i < 105; i++) {
        db.prepare("INSERT INTO runs (id, data) VALUES (?, ?)").run(
          `settled-${i}`,
          JSON.stringify({ ...base, id: `settled-${i}`, threadId: `old-${i}`, status: "completed" }),
        );
      }
      const listed = (await host.list()).runs;
      expect(listed.some(r => r.id === active.id)).toBe(true);
    });

    it("M1 & M2: durable queueSeq survives clock rollback and lowering maxConcurrent still allows nested deadlock breaker", async () => {
      const host = await setup({ maxConcurrent: 2, maxDepth: 2 });
      const p1 = await host.create("origin", "Parent 1");
      const p2 = await host.create("origin", "Parent 2");
      // Lower maxConcurrent to 1 while 2 depth-1 parents are already working
      host.harness.behavior.setSettings({ maxConcurrent: 1 });
      const c1 = await host.create(p1.threadId, "Child of p1");
      const c2 = await host.create(p2.threadId, "Child of p2");
      await new Promise(resolve => setTimeout(resolve, 25));
      // Once both working parents have queued children, deadlock breaker admits c1 even though cap was lowered to 1
      const runs = (await host.list()).runs;
      expect(runs.find(r => r.id === c1.id)!.status).toBe("running");
      expect(runs.find(r => r.id === c2.id)!.status).toBe("queued");
      expect(runs.find(r => r.id === c2.id)!.queueSeq).toBeGreaterThan(0);
    });
  });

  describe("Tier 2: subagent_batch fan-in", () => {
    it("creates members atomically, queues overflow, and delivers one combined report with digest once all settle", async () => {
      const host = await setup({ maxConcurrent: 2 });
      const created = JSON.parse(
        (await host.harness.behavior.callAgentTool(
          "subagent_batch",
          {
            title: "PR review panel",
            tasks: [
              { title: "Lens 1", task: "Check auth." },
              { title: "Lens 2", task: "Check SQL." },
              { title: "Lens 3", task: "Check tests." },
              { title: "Lens 4", task: "Check docs." },
            ],
          },
          { threadId: "origin", projectId: "project" },
        )) as string,
      ) as { batch: string; state: string; runs: { id: string; status: string; threadId: string | null }[] };

      expect(created.state).toBe("open");
      expect(created.runs.map(r => r.status)).toEqual(["running", "running", "queued", "queued"]);
      expect(sentTo(host, "origin")).toHaveLength(0);

      // Settle members 1, 2, 3 one by one -> STILL zero notifications to origin
      for (let i = 0; i < 3; i++) {
        const run = (await host.list()).runs.find(r => r.id === created.runs[i]!.id)!;
        expect(run.threadId).toBeTruthy();
        host.setOutput(`Report from lens ${i + 1}`, run.threadId!);
        host.threads.get(run.threadId!)!.status = "idle";
        await host.harness.behavior.emitThreadEvent("thread.idle", {
          thread: host.threads.get(run.threadId!)!,
          lastAssistantText: `Report from lens ${i + 1}`,
        });
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(sentTo(host, "origin")).toHaveLength(0);

      // Inspect batch status mid-flight
      const midStatus = JSON.parse(
        (await host.harness.behavior.callAgentTool(
          "subagent_status",
          { batch: created.batch },
          { threadId: "origin" },
        )) as string,
      );
      expect(midStatus.batch.state).toBe("open");
      expect(midStatus.batch.counts).toMatchObject({ total: 4, completed: 3, working: 1 });

      // Settle member 4 -> delivers EXACTLY ONE combined batch report
      const run4 = (await host.list()).runs.find(r => r.id === created.runs[3]!.id)!;
      host.setOutput("Report from lens 4", run4.threadId!);
      host.threads.get(run4.threadId!)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(run4.threadId!)!,
        lastAssistantText: "Report from lens 4",
      });
      await new Promise(resolve => setTimeout(resolve, 25));

      const messages = sentTo(host, "origin");
      expect(messages).toHaveLength(1);
      const report = messages[0]!.input[0]!.text;
      expect(report).toContain(`Subagent batch "PR review panel" (${created.batch}) settled: 4 completed.`);
      expect(report).toContain(`[subagent batch ${created.batch} member 1/4]`);
      expect(report).toContain(`[subagent batch ${created.batch} member 4/4]`);
      expect(report).toContain("Report from lens 1");
      expect(report).toContain("Report from lens 4");

      const listed = await host.list();
      const storedBatch = listed.batches.find(b => b.id === created.batch)!;
      expect(storedBatch.state).toBe("delivered");
      expect(storedBatch.envelopeDigest).toMatch(/^[0-9a-f]{64}$/);
    });

    it("supports subagent_kill({ batch }), detach as terminal, resume while open vs after delivered, and rejects timeout: 0 or invalid member atomically", async () => {
      const host = await setup({ maxConcurrent: 4 });
      await expect(
        host.harness.behavior.callAgentTool(
          "subagent_batch",
          {
            title: "Bad batch",
            tasks: [
              { task: "Good task" },
              { task: "Bad reasoning", model: "claude-haiku-4-5", reasoningLevel: "xhigh" },
            ],
          },
          { threadId: "origin", projectId: "project" },
        ),
      ).rejects.toThrow(/not supported/);
      expect((await host.list()).runs).toHaveLength(0);
      expect((await host.list()).batches).toHaveLength(0);

      await expect(
        host.harness.behavior.callAgentTool(
          "subagent_batch",
          {
            title: "Unlimited member",
            tasks: [{ task: "A", timeout: 0 }, { task: "B" }],
          },
          { threadId: "origin", projectId: "project" },
        ),
      ).rejects.toThrow(/finite timeout/);

      // Create valid 2-member batch: detach #1 (no separate detach send), resume #2 while open, then kill batch
      const batchRes = JSON.parse(
        (await host.harness.behavior.callAgentTool(
          "subagent_batch",
          {
            title: "Mixed outcomes",
            tasks: [
              { title: "M1", task: "Task 1" },
              { title: "M2", task: "Task 2" },
            ],
          },
          { threadId: "origin", projectId: "project" },
        )) as string,
      ) as { batch: string; runs: { id: string; threadId: string }[] };

      await host.harness.behavior.callRpc("detach", { id: batchRes.runs[0]!.id });
      expect(sentTo(host, "origin")).toHaveLength(0);

      await host.harness.behavior.callAgentTool(
        "subagent_kill",
        { batch: batchRes.batch, reason: "Cancel batch" },
        { threadId: "origin" },
      );
      expect(sentTo(host, "origin")).toHaveLength(1);
      expect(sentTo(host, "origin")[0]!.input[0]!.text).toContain("1 killed, 1 detached.");

      // Resuming M2 AFTER batch delivered delivers individually via legacy envelope
      await host.harness.behavior.callAgentTool(
        "subagent_resume",
        { id: batchRes.runs[1]!.id, message: "Finish up" },
        { threadId: "origin" },
      );
      host.threads.get(batchRes.runs[1]!.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(batchRes.runs[1]!.threadId)!,
        lastAssistantText: "Post-batch follow-up",
      });
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(sentTo(host, "origin")).toHaveLength(2);
      expect(sentTo(host, "origin")[1]!.input[0]!.text).toMatch(/^Subagent "M2"/);
    });

    it("Phase 2: keeps a nested worker alive on thread.idle while its child batch is open and wakes it on delivery", async () => {
      const host = await setup({ maxConcurrent: 4, maxDepth: 2 });
      const worker = await host.create("origin", "Coordinator worker");
      const childBatch = JSON.parse(
        (await host.harness.behavior.callAgentTool(
          "subagent_batch",
          {
            title: "Nested panel",
            tasks: [{ task: "Sub 1" }, { task: "Sub 2" }],
          },
          { threadId: worker.threadId, projectId: "project" },
        )) as string,
      ) as { batch: string; runs: { id: string; threadId: string }[] };

      // Coordinator ends its turn -> stays working with continuation.reason === "batch"
      host.threads.get(worker.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(worker.threadId)!,
        lastAssistantText: "Waiting for nested panel.",
      });
      await new Promise(resolve => setTimeout(resolve, 25));
      expect((await host.list()).runs.find(r => r.id === worker.id)).toMatchObject({
        status: "running",
        continuation: { reason: "batch" },
      });
      expect(host.harness.inspection.sdk.callsTo("threads.archive").some(c => (c[0] as { threadId: string }).threadId === worker.threadId)).toBe(false);

      // Both child batch members finish -> combined report delivered to coordinator worker thread
      for (const m of childBatch.runs) {
        host.threads.get(m.threadId)!.status = "idle";
        await host.harness.behavior.emitThreadEvent("thread.idle", {
          thread: host.threads.get(m.threadId)!,
          lastAssistantText: "Done",
        });
      }
      await new Promise(resolve => setTimeout(resolve, 35));
      expect(sentTo(host, worker.threadId).some(m => m.input[0]!.text.includes("Subagent batch \"Nested panel\""))).toBe(true);
    });
  });

  describe("Tier 2: workspace routing and worktree retention", () => {
    it("routes directory (reuse existing, unmanaged host, cross-project error) and worktree with stop-without-archive retention and restore", async () => {
      const host = await setup({ worktreeRetentionHours: 24 });
      const envs = new Map<string, Record<string, unknown>>([
        [
          "environment",
          {
            id: "environment",
            hostId: "host-1",
            projectId: "project",
            path: "/repo/main",
            branchName: "main",
            isGitRepo: true,
            status: "ready",
            lifecycle: { phase: "active" },
            hostLifecycle: "active",
          },
        ],
        [
          "env-existing",
          {
            id: "env-existing",
            hostId: "host-1",
            projectId: "project",
            path: "/repo/review-existing",
            branchName: "pr-1",
            isGitRepo: true,
            status: "ready",
            lifecycle: { phase: "active" },
          },
        ],
        [
          "env-other-project",
          {
            id: "env-other-project",
            hostId: "host-1",
            projectId: "other-project",
            path: "/repo/other",
            branchName: "main",
            isGitRepo: true,
            status: "ready",
            lifecycle: { phase: "active" },
          },
        ],
        [
          "env-wt-1",
          {
            id: "env-wt-1",
            hostId: "host-1",
            projectId: "project",
            path: "/tmp/bb-wt-1",
            branchName: "bb/wt-1",
            isGitRepo: true,
            isWorktree: true,
            status: "ready",
            lifecycle: { phase: "active" },
          },
        ],
      ]);

      host.harness.inspection.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => {
        const env = envs.get(environmentId);
        if (!env) throw Object.assign(new Error("404 not found"), { status: 404 });
        return env as never;
      });
      host.harness.inspection.sdk.stub(
        "environments.list",
        async (args: { projectId?: string; hostId?: string; path?: string }) =>
          [...envs.values()].filter(
            e =>
              (!args.projectId || e.projectId === args.projectId) &&
              (!args.hostId || e.hostId === args.hostId) &&
              (!args.path || e.path === args.path),
          ) as never,
      );
      host.harness.inspection.sdk.stub("hosts.directory", async ({ path }: { path: string }) => {
        if (path === "/missing/dir") throw new Error("ENOENT");
        return { directory: path, parent: "/", entries: [], roots: ["/"] } as never;
      });
      host.harness.inspection.sdk.stub("threads.spawn", async (args: Record<string, unknown>) => {
        const env = args.environment as { type: string; workspace?: { type?: string }; environmentId?: string };
        const id = `ws-child-${host.threads.size}`;
        const environmentId =
          env.type === "reuse"
            ? env.environmentId!
            : env.workspace?.type === "managed-worktree"
              ? "env-wt-1"
              : "env-unmanaged";
        const thread = makeThreadResponse({
          id,
          projectId: String(args.projectId),
          environmentId,
          providerId: String(args.providerId ?? "pi"),
          status: "active",
          visibility: "hidden",
        });
        host.threads.set(id, thread);
        return thread;
      });
      const restoredCalls: string[] = [];
      host.harness.inspection.sdk.stub("threads.restoreEnvironment", async ({ threadId }: { threadId: string }) => {
        restoredCalls.push(threadId);
        const t = host.threads.get(threadId)!;
        t.canRestoreEnvironment = false;
        t.status = "idle";
        return t;
      });

      // 1. Existing same-project directory -> reuse env-existing
      await host.create("origin", "Check existing dir", { directory: "/repo/review-existing" });
      expect(host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0]).toMatchObject({
        environment: { type: "reuse", environmentId: "env-existing" },
      });

      // 2. Fresh host directory -> unmanaged host workspace
      await host.create("origin", "Check fresh dir", { directory: "/repo/fresh-checkout" });
      expect(host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0]).toMatchObject({
        environment: { type: "host", hostId: "host-1", workspace: { type: "unmanaged", path: "/repo/fresh-checkout" } },
      });

      // 3. Another project's directory -> rejected
      await expect(host.create("origin", "Bad dir", { directory: "/repo/other" })).rejects.toThrow(/another project/);
      await expect(host.create("origin", "Missing dir", { directory: "/missing/dir" })).rejects.toThrow(/Directory not found/);
      await expect(host.create("origin", "SHA base", { worktree: true, baseBranch: "1db326bd1ee0" })).rejects.toThrow(/branch name/);

      // 4. Worktree run -> managed-worktree cut from parent branch "main", stopped WITHOUT archiving on settle
      const wt = await host.create("origin", "Isolated probe", { worktree: true });
      expect(host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0]).toMatchObject({
        environment: {
          type: "host",
          hostId: "host-1",
          workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } },
        },
      });
      host.threads.get(wt.threadId)!.status = "idle";
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(wt.threadId)!,
        lastAssistantText: "Probe finished.",
      });
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(host.threads.get(wt.threadId)!.archivedAt).toBeNull();
      const wtNote = sentTo(host, "origin").at(-1)!.input[0]!.text;
      expect(wtNote.split("\n")[0]).toContain("Workspace: worktree /tmp/bb-wt-1 (branch bb/wt-1 from main)");

      // 5. Explicit removeWorktree archives and marks releasedAt; resuming after release triggers restoreEnvironment
      await host.harness.behavior.callAgentTool(
        "subagent_kill",
        { id: wt.id, removeWorktree: true },
        { threadId: "origin" },
      );
      expect(host.threads.get(wt.threadId)!.archivedAt).not.toBeNull();
      expect((await host.list()).runs.find(r => r.id === wt.id)!.workspace.releasedAt).not.toBeNull();

      host.threads.get(wt.threadId)!.canRestoreEnvironment = true;
      await host.harness.behavior.callAgentTool(
        "subagent_resume",
        { id: wt.id, message: "Verify fix" },
        { threadId: "origin" },
      );
      expect(restoredCalls).toEqual([wt.threadId]);
      // Next reconcile sees restored idle thread and delivers the resume message
      await reconcileOnce(host);
      expect((await host.list()).runs.find(r => r.id === wt.id)).toMatchObject({
        status: "running",
        outputWarning: expect.stringContaining("Restored worktree"),
      });
    });
  });

  describe("Tier 2: cross-provider and forgiving model routing", () => {
    it("resolves cross-provider defaults, shorthand models, never-raise permissions, and serviceTier drops", async () => {
      const host = await setup();
      host.harness.inspection.sdk.stub("providers.list", async () => [
        {
          id: "pi",
          displayName: "Pi",
          available: true,
          capabilities: { permissionModes: ["full"], supportsServiceTier: false },
          reasoningLevels: [{ id: "high", label: "High" }, { id: "xhigh", label: "Extra High" }],
        },
        {
          id: "codex",
          displayName: "Codex",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"], supportsServiceTier: true },
          serviceTiers: [{ id: "default" }, { id: "fast" }],
        },
      ] as never);
      host.harness.inspection.sdk.stub("providers.models", async ({ providerId }: { providerId?: string }) => {
        if (providerId === "codex") {
          return {
            modelLoadError: null,
            models: [
              {
                ...catalogModel("gpt-6.1-sol", ["medium", "high"]),
                isDefault: true,
                supportedServiceTiers: [{ id: "default" }, { id: "fast" }],
              },
              {
                ...catalogModel("openai/gpt-6.2-sol-fast", ["medium"]),
                supportedServiceTiers: [],
              },
            ],
            selectedOnlyModels: [],
          } as never;
        }
        return {
          modelLoadError: null,
          models: [
            {
              ...catalogModel("vercel-ai-gateway/anthropic/claude-opus-5.5", ["low", "high", "xhigh"]),
              isDefault: true,
              routeProviderId: "vercel-ai-gateway",
            },
          ],
          selectedOnlyModels: [],
        } as never;
      });
      host.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({
        model: "vercel-ai-gateway/anthropic/claude-opus-5.5",
        reasoningLevel: "high",
        permissionMode: "full",
        serviceTier: "fast",
        source: "client/thread/start",
      }));

      // 1. Shorthand model + forgiving reasoning label on Pi resolves to canonical route and drops unsupported fast tier
      const piRun = await host.create("origin", "Audit via shorthand", {
        model: "claude-opus-5.5",
        reasoningLevel: "Extra High",
      });
      expect(host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0]).toMatchObject({
        providerId: "pi",
        model: "vercel-ai-gateway/anthropic/claude-opus-5.5",
        reasoningLevel: "xhigh",
        serviceTier: undefined,
      });
      expect((await host.list()).runs.find(r => r.id === piRun.id)).toMatchObject({
        requestedModel: "claude-opus-5.5",
        executionNotes: [expect.stringContaining('Dropped service tier "fast"')],
      });

      // 2. Cross-provider spawn on Codex picks codex isDefault ("gpt-6.1-sol") and keeps supported fast tier
      await host.create("origin", "Cross-provider check", { provider: "Codex" });
      expect(host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0]).toMatchObject({
        providerId: "codex",
        model: "gpt-6.1-sol",
        reasoningLevel: "high",
        serviceTier: "fast",
      });

      // 3. Codex -fast model resets inherited fast tier to explicit "default" instead of omitting or crashing
      await host.create("origin", "Fast model check", { provider: "codex", model: "gpt-6.2-sol-fast" });
      expect(host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0]).toMatchObject({
        providerId: "codex",
        model: "openai/gpt-6.2-sol-fast",
        serviceTier: "default",
      });

      // 4. Never-raise permissions: accept-edits codex owner cannot launch full-only pi worker
      host.threads.get("origin")!.providerId = "codex";
      host.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({
        model: "gpt-6.1-sol",
        reasoningLevel: "high",
        permissionMode: "accept-edits",
        serviceTier: "default",
        source: "client/thread/start",
      }));
      await expect(host.create("origin", "Should reject escalation", { provider: "pi" })).rejects.toThrow(
        /never raise permissions/,
      );

      // 5. Unknown model includes cross-provider hint
      await expect(host.create("origin", "Wrong provider model", { model: "claude-opus-5.5" })).rejects.toThrow(
        /pi lists vercel-ai-gateway\/anthropic\/claude-opus-5\.5; pass provider: "pi"/,
      );
    });
  });

  describe("Tier 2 Astra review regressions", () => {
    it("B1: retention sweep keeps dirty worktrees and notifies once, releasing only provably clean worktrees", async () => {
      const host = await setup({ worktreeRetentionHours: 1 });
      const envs = new Map<string, Record<string, unknown>>([
        [
          "environment",
          {
            id: "environment",
            hostId: "host-1",
            projectId: "project",
            path: "/repo/main",
            branchName: "main",
            isGitRepo: true,
            managed: true,
            status: "ready",
            lifecycle: { phase: "active" },
            hostLifecycle: "active",
          },
        ],
        [
          "env-wt-dirty",
          {
            id: "env-wt-dirty",
            hostId: "host-1",
            projectId: "project",
            path: "/tmp/wt-dirty",
            branchName: "bb/dirty",
            isGitRepo: true,
            isWorktree: true,
            managed: true,
            status: "ready",
            lifecycle: { phase: "active" },
          },
        ],
      ]);
      host.harness.inspection.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => envs.get(environmentId) as never);
      host.harness.inspection.sdk.stub("threads.spawn", async (args: { projectId: string }) => {
        const thread = makeThreadResponse({
          id: "wt-worker-1",
          projectId: args.projectId,
          environmentId: "env-wt-dirty",
          providerId: "pi",
          status: "active",
          visibility: "hidden",
        });
        host.threads.set(thread.id, thread);
        return thread;
      });
      let dirty = true;
      host.harness.inspection.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
        if (method === "workspaceStatus") {
          return {
            outcome: "available",
            workspace: {
              workingTree: {
                hasUncommittedChanges: dirty,
                fileCount: dirty ? 2 : 0,
                state: dirty ? "dirty_uncommitted" : "clean",
              },
            },
          } as never;
        }
        if (method === "otherRepoChanges") {
          return { "env-wt-dirty": { repos: null } } as never;
        }
        return {} as never;
      });

      const wt = await host.create("origin", "Edit files", { worktree: true });
      host.threads.get(wt.threadId)!.status = "idle";
      await reconcileOnce(host);
      // Backdate settledAt past 1 hour
      setRun(host, wt.id, { settledAt: Date.now() - 2 * 3_600_000 });

      const sendsBefore = sentTo(host, "origin").length;
      await reconcileOnce(host);
      // Dirty worktree MUST NOT be archived; owner gets one notice
      expect(host.threads.get(wt.threadId)!.archivedAt).toBeNull();
      expect((await host.list()).runs[0]!.workspace.releasedAt).toBeNull();
      expect((await host.list()).runs[0]!.workspace.retentionDeferredAt).not.toBeNull();
      expect(sentTo(host, "origin").length).toBe(sendsBefore + 1);
      expect(sentTo(host, "origin").at(-1)!.input[0]!.text).toContain("uncommitted changes");

      // Second sweep does NOT spam a duplicate notice
      await reconcileOnce(host);
      expect(sentTo(host, "origin").length).toBe(sendsBefore + 1);

      // Once clean, automatic sweep releases and archives
      dirty = false;
      await reconcileOnce(host);
      expect(host.threads.get(wt.threadId)!.archivedAt).not.toBeNull();
      expect((await host.list()).runs[0]!.workspace.releasedAt).not.toBeNull();
    });

    it("B2: thread.idle emitted when restoreEnvironment finishes delivers resume once instead of settling the old turn", async () => {
      const host = await setup();
      const run = await host.create("origin", "Worktree task.");
      host.threads.get(run.threadId)!.status = "idle";
      host.setOutput("Old turn output", run.threadId);
      await reconcileOnce(host);

      // Mark run as released worktree needing restore
      setRun(host, run.id, {
        workspace: {
          mode: "worktree",
          requestedPath: null,
          baseBranch: "main",
          hostId: "host-1",
          environmentId: "env-wt",
          path: "/tmp/wt",
          branchName: "bb/wt",
          releasedAt: Date.now(),
          releasePending: false,
          retentionDeferredAt: null,
        },
      });
      host.threads.get(run.threadId)!.canRestoreEnvironment = true;
      host.harness.inspection.sdk.stub("threads.restoreEnvironment", async ({ threadId }: { threadId: string }) => {
        const t = host.threads.get(threadId)!;
        t.canRestoreEnvironment = false;
        t.status = "idle";
        return t;
      });

      const originSendsBefore = sentTo(host, "origin").length;
      const workerSendsBefore = sentTo(host, run.threadId).length;
      await host.harness.behavior.callAgentTool(
        "subagent_resume",
        { id: run.id, message: "Continue with step 2" },
        { threadId: "origin" },
      );

      // BB emits thread.idle when restore finishes BEFORE reconcile runs
      await host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: host.threads.get(run.threadId)!,
        lastAssistantText: "Old turn output",
      });
      await new Promise(resolve => setTimeout(resolve, 25));

      // Must have sent the resume instructions once and stayed running (NOT completed with old output!)
      expect(sentTo(host, "origin").length).toBe(originSendsBefore);
      expect(sentTo(host, run.threadId).length).toBe(workerSendsBefore + 1);
      expect(sentTo(host, run.threadId).at(-1)!.input[0]!.text).toContain("Continue with step 2");
      expect((await host.list()).runs[0]).toMatchObject({ status: "running", pendingResume: null });
    });

    it("B3: late child batch report skips a settled unarchived worktree coordinator and delivers to root", async () => {
      const host = await setup({ maxConcurrent: 4, maxDepth: 2 });
      const coord = await host.create("origin", "Worktree coordinator");
      // Make coordinator a retained worktree run so it stays UNARCHIVED when killed
      setRun(host, coord.id, {
        workspace: {
          mode: "worktree",
          requestedPath: null,
          baseBranch: "main",
          hostId: "host-1",
          environmentId: "env-wt",
          path: "/tmp/wt-coord",
          branchName: "bb/coord",
          releasedAt: null,
          releasePending: false,
          retentionDeferredAt: null,
        },
      });
      const childBatch = JSON.parse(
        (await host.harness.behavior.callAgentTool(
          "subagent_batch",
          {
            title: "Child batch",
            tasks: [{ task: "C1" }, { task: "C2" }],
          },
          { threadId: coord.threadId, projectId: "project" },
        )) as string,
      ) as { batch: string; runs: { id: string; threadId: string }[] };

      // Kill coordinator while children are running -> coordinator stays UNARCHIVED (retained worktree!)
      await host.harness.behavior.callAgentTool("subagent_kill", { id: coord.id }, { threadId: "origin" });
      expect(host.threads.get(coord.threadId)!.archivedAt).toBeNull();

      const coordSendsBefore = sentTo(host, coord.threadId).length;
      const originSendsBefore = sentTo(host, "origin").length;
      for (const m of childBatch.runs) {
        host.threads.get(m.threadId)!.status = "idle";
        await host.harness.behavior.emitThreadEvent("thread.idle", {
          thread: host.threads.get(m.threadId)!,
          lastAssistantText: "Child result",
        });
      }
      await new Promise(resolve => setTimeout(resolve, 35));

      // Late batch report MUST go to origin, NOT restart the settled hidden worktree coordinator!
      expect(sentTo(host, coord.threadId).length).toBe(coordSendsBefore);
      expect(sentTo(host, "origin").length).toBe(originSendsBefore + 1);
      expect(sentTo(host, "origin").at(-1)!.input[0]!.text).toContain('Subagent batch "Child batch"');
    });

    it("S6: killBatch on a delivered batch does not kill a member that was later resumed independently", async () => {
      const host = await setup({ maxConcurrent: 4 });
      const b = JSON.parse(
        (await host.harness.behavior.callAgentTool(
          "subagent_batch",
          { title: "Done batch", tasks: [{ task: "A" }, { task: "B" }] },
          { threadId: "origin", projectId: "project" },
        )) as string,
      ) as { batch: string; runs: { id: string; threadId: string }[] };

      for (const m of b.runs) {
        host.threads.get(m.threadId)!.status = "idle";
        await host.harness.behavior.emitThreadEvent("thread.idle", {
          thread: host.threads.get(m.threadId)!,
          lastAssistantText: "Done",
        });
      }
      await new Promise(resolve => setTimeout(resolve, 35));

      // Independently resume member A after batch is delivered
      await host.harness.behavior.callAgentTool(
        "subagent_resume",
        { id: b.runs[0]!.id, message: "Independent follow-up" },
        { threadId: "origin" },
      );
      expect((await host.list()).runs.find(r => r.id === b.runs[0]!.id)!.status).toBe("running");

      // Calling killBatch on the old delivered batch MUST NOT kill member A!
      await host.harness.behavior.callAgentTool("subagent_kill", { batch: b.batch }, { threadId: "origin" });
      expect((await host.list()).runs.find(r => r.id === b.runs[0]!.id)!.status).toBe("running");

      // And batch status counts remain frozen at 2 completed (not 1 working)
      const batchStatus = JSON.parse(
        (await host.harness.behavior.callAgentTool("subagent_status", { batch: b.batch }, { threadId: "origin" })) as string,
      );
      expect(batchStatus.batch.counts).toMatchObject({ total: 2, completed: 2, working: 0 });
    });

    it("S7 & S8: rejects plugin-held string heldBy and nested worktree from a different-repo directory", async () => {
      const host = await setup();
      const envs = new Map<string, Record<string, unknown>>([
        [
          "environment",
          {
            id: "environment",
            hostId: "host-1",
            projectId: "project",
            path: "/repo/other-repo",
            branchName: "main",
            isGitRepo: true,
            isWorktree: false,
            managed: false,
            status: "ready",
            lifecycle: { phase: "active" },
            hostLifecycle: "active",
          },
        ],
        [
          "env-plugin-held",
          {
            id: "env-plugin-held",
            hostId: "host-1",
            projectId: "project",
            path: "/repo/held",
            branchName: "main",
            isGitRepo: true,
            status: "ready",
            lifecycle: { phase: "active" },
            heldBy: "plugin:workforest",
          },
        ],
      ]);
      host.harness.inspection.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => envs.get(environmentId) as never);
      host.harness.inspection.sdk.stub("environments.list", async ({ path }: { path?: string }) =>
        [...envs.values()].filter(e => !path || e.path === path) as never,
      );
      host.harness.inspection.sdk.stub("hosts.directory", async ({ path }: { path: string }) => ({ directory: path }) as never);
      host.harness.inspection.sdk.stub("projects.get", async () => ({
        id: "project",
        kind: "standard",
        name: "Main",
        gitRemoteUrl: null,
        sources: [
          {
            id: "src-1",
            projectId: "project",
            hostId: "host-1",
            type: "local_path",
            path: "/repo/main-project",
            isDefault: true,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
        createdAt: 0,
        updatedAt: 0,
      }) as never);

      await expect(host.create("origin", "Try held dir", { directory: "/repo/held" })).rejects.toThrow(/held by another plugin/);
      await expect(host.create("origin", "Wrong repo worktree", { worktree: true })).rejects.toThrow(
        /project's main repository/,
      );
    });

    it("guards unmanaged linked worktrees against repo mismatch while allowing same-repo manual worktrees", async () => {
      const host = await setup();
      let anchorEnv: Record<string, unknown> = {
        id: "environment",
        hostId: "host-1",
        projectId: "project",
        path: "/repos/other-repo/wt-feature",
        branchName: "feature/x",
        isGitRepo: true,
        isWorktree: true,
        managed: false,
        status: "ready",
        lifecycle: { phase: "active" },
        hostLifecycle: "active",
      };
      let projectResponse: Record<string, unknown> = {
        id: "project",
        kind: "standard",
        name: "Main",
        gitRemoteUrl: null,
        sources: [
          {
            id: "src-1",
            projectId: "project",
            hostId: "host-1",
            type: "local_path",
            path: "/repos/main-project/main",
            isDefault: true,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
        createdAt: 0,
        updatedAt: 0,
      };
      let listedWorktrees: { path: string; branch: string | null; locked: boolean; prunable: boolean }[] | Error = [
        { path: "/private/tmp/main-project-wt", branch: "feature/same-repo", locked: false, prunable: false },
        { path: "/repos/main-project/prunable-wt", branch: "feature/stale", locked: false, prunable: true },
      ];

      host.harness.inspection.sdk.stub("environments.get", async () => anchorEnv as never);
      host.harness.inspection.sdk.stub("projects.get", async () => projectResponse as never);
      host.harness.inspection.sdk.stub("hosts.directory", async ({ path }: { path: string }) => ({
        directory: path.startsWith("/tmp/") ? `/private${path}` : path,
      }) as never);
      host.harness.inspection.sdk.stub("plugins.callRpc", async (args: { pluginId: string; method: string }) => {
        if (args.pluginId === "environment-git-worktree" && args.method === "listExistingWorktrees") {
          if (listedWorktrees instanceof Error) throw listedWorktrees;
          return { worktrees: listedWorktrees } as never;
        }
        return {} as never;
      });
      host.harness.inspection.sdk.stub("threads.spawn", async (args: Record<string, unknown>) => {
        const id = `wt-guard-${host.threads.size}`;
        const thread = makeThreadResponse({
          id,
          projectId: String(args.projectId),
          environmentId: `env-${id}`,
          providerId: String(args.providerId ?? "pi"),
          status: "active",
          visibility: "hidden",
        });
        host.threads.set(id, thread);
        return thread;
      });

      // 1. Unmanaged worktree from a different repo -> rejected (both create and batch)
      await expect(host.create("origin", "Other repo wt", { worktree: true })).rejects.toThrow(
        /project's main repository/,
      );
      await expect(
        host.harness.behavior.callAgentTool(
          "subagent_batch",
          {
            title: "Batch other repo wt",
            worktree: true,
            tasks: [
              { task: "Task A", timeout: 60 },
              { task: "Task B", timeout: 60 },
            ],
          },
          { threadId: "origin", projectId: "project" },
        ),
      ).rejects.toThrow(/project's main repository/);

      // 2. Prunable worktree entry -> rejected
      anchorEnv = { ...anchorEnv, path: "/repos/main-project/prunable-wt", branchName: "feature/stale" };
      await expect(host.create("origin", "Prunable wt", { worktree: true })).rejects.toThrow(
        /project's main repository/,
      );

      // 3. Same-repo manual worktree (symlinked path canonicalized via hosts.directory, plus subdirectory) -> allowed
      anchorEnv = { ...anchorEnv, path: "/tmp/main-project-wt/packages/app", branchName: "feature/same-repo" };
      await host.create("origin", "Same repo manual wt", { worktree: true });
      expect(host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0]).toMatchObject({
        environment: {
          type: "host",
          hostId: "host-1",
          workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "feature/same-repo" } },
        },
      });

      // 4. Unmanaged worktree that is literally the project's configured source path (e.g. bare-repo layout) -> allowed even if RPC fails
      listedWorktrees = new Error("plugin unavailable");
      anchorEnv = { ...anchorEnv, path: "/repos/main-project/main", branchName: "main" };
      await host.create("origin", "Project source worktree", { worktree: true });
      expect(host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0]).toMatchObject({
        environment: {
          type: "host",
          hostId: "host-1",
          workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } },
        },
      });

      // 5. Unmanaged worktree outside project source when listExistingWorktrees RPC fails -> fails closed
      anchorEnv = { ...anchorEnv, path: "/tmp/main-project-wt", branchName: "feature/same-repo" };
      await expect(host.create("origin", "Unverifiable wt", { worktree: true })).rejects.toThrow(
        /Could not verify.*unmanaged worktree/,
      );

      // 6. Personal project / project without a local_path source on this host -> rejected
      projectResponse = { ...projectResponse, kind: "personal", sources: [] };
      await expect(host.create("origin", "Personal project wt", { worktree: true })).rejects.toThrow(
        /project repository checkout on this machine/,
      );
    });
  });
});
