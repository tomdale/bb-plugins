// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import type { ComponentType } from "react";
import { fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalThreadTabProps, JsonValue } from "@get-bb/plugin-sdk/app";
import { makeRun } from "./run-fixture.ts";

/** The action-variant component of the registered tab, narrowed for renderSlot. */
function tabComponent(app: Awaited<ReturnType<typeof loadPluginApp>>) {
  return app.tabs[0] as unknown as {
    component: ComponentType<ExperimentalThreadTabProps & { params: JsonValue | null }>;
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

it("opens on the Active then Inactive list view with status summaries, standard BB provider/model/reasoning UI, and tree hierarchy without depth numbers", async () => {
  const app = await loadPluginApp(() => import("../app.tsx"));
  const now = Date.now();
  const slot = renderSlot(
    tabComponent(app),
    { threadId: "origin", environment: null, params: null },
    {
      rpc: {
        list: () => ({
          runs: [
            makeRun({
              id: "parent",
              title: "Audit CSRF middleware",
              threadId: "parent-thread",
              status: "running",
              providerId: "pi",
              model: "vercel-ai-gateway/openai/gpt-6.1-sol",
              reasoningLevel: "medium",
              statusSummary: "Verified 12 of 14 mutating API routes.",
              createdAt: now - 60_000,
            }),
            makeRun({
              id: "child-done",
              ownerThreadId: "parent-thread",
              title: "List unguarded webhook routes",
              threadId: "child-done-thread",
              depth: 2,
              status: "completed",
              providerId: "pi",
              model: "claude-haiku-4-5",
              reasoningLevel: "low",
              statusSummary: "Confirmed both webhook endpoints verify HMAC signatures.",
              createdAt: now - 50_000,
            }),
            makeRun({
              id: "settled",
              title: "Run legacy cookie suite",
              threadId: "settled-thread",
              status: "timed-out",
              providerId: "codex",
              model: "gpt-5.4",
              reasoningLevel: "high",
              statusSummary: "Stalled waiting for the Vitest port lock.",
              error: "Subagent timeout exceeded (600s).",
              createdAt: now - 12 * 60_000,
            }),
          ],
        }),
      },
    },
  );
  cleanups.push(() => slot.lifecycle.unmount());

  const activeGroup = await slot.findByRole("group", { name: "Active subagents" });
  const inactiveGroup = await slot.findByRole("group", { name: "Inactive subagents" });
  expect(activeGroup.textContent).toContain("Audit CSRF middleware");
  // Option A: settled child of an active parent stays nested in the active subtree
  expect(activeGroup.textContent).toContain("List unguarded webhook routes");
  expect(inactiveGroup.textContent).toContain("Run legacy cookie suite");

  // Status summaries and standard BB provider icon + model display name + reasoning level
  expect(slot.getByText("Verified 12 of 14 mutating API routes.")).toBeTruthy();
  expect(slot.getByText("Confirmed both webhook endpoints verify HMAC signatures.")).toBeTruthy();
  expect(slot.container.querySelectorAll('[data-provider-id="pi"]').length).toBe(2);
  expect(slot.container.querySelectorAll('[data-provider-id="codex"]').length).toBe(1);
  expect(slot.getByText("GPT-6.1 Sol")).toBeTruthy();
  expect(slot.getByText("Claude Haiku 4.5")).toBeTruthy();
  expect(slot.getByText("GPT-5.4")).toBeTruthy();
  expect(slot.getByText("Medium")).toBeTruthy();
  expect(slot.getByText("Low")).toBeTruthy();
  expect(slot.getByText("High")).toBeTruthy();

  // Never renders numeric depth labels or "thinking:" prefix
  expect(slot.queryByText(/depth\s+\d/i)).toBeNull();
  expect(slot.queryByText(/thinking:/i)).toBeNull();
  // Initial view is the list, not the transcript
  expect(slot.queryByTestId("bb-thread-chat")).toBeNull();
});

it("drills into a subagent's detail view, navigates parent/child links, and detaches into a child thread", async () => {
  const app = await loadPluginApp(() => import("../app.tsx"));
  const now = Date.now();
  const slot = renderSlot(
    tabComponent(app),
    { threadId: "origin", environment: null, params: null },
    {
      rpc: {
        list: () => ({
          runs: [
            makeRun({
              id: "parent",
              title: "Audit CSRF middleware",
              threadId: "parent-thread",
              status: "running",
              createdAt: now - 60_000,
            }),
            makeRun({
              id: "child",
              ownerThreadId: "parent-thread",
              title: "Check OAuth callback state",
              threadId: "child-thread",
              depth: 2,
              status: "running",
              statusSummary: "Tracing signed state cookie verification.",
              createdAt: now - 38_000,
            }),
          ],
        }),
        detach: () => ({ threadId: "parent-thread" }),
      },
    },
  );
  cleanups.push(() => slot.lifecycle.unmount());

  // Click child row to open its detail view
  fireEvent.click(await slot.findByRole("button", { name: /Check OAuth callback state/ }));
  expect((await slot.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("child-thread");
  expect(slot.getByText("Tracing signed state cookie verification.")).toBeTruthy();

  // Click parent breadcrumb link in the detail header to jump to parent
  fireEvent.click(slot.getByRole("button", { name: "Parent subagent: Audit CSRF middleware" }));
  expect((await slot.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("parent-thread");
  expect(slot.getByRole("group", { name: "Spawned subagents" }).textContent).toContain("Check OAuth callback state");

  // Click Detach subagent
  fireEvent.click(slot.getByRole("button", { name: "Detach subagent" }));
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(slot.inspection.rpcCalls.some(call => call.method === "detach")).toBe(true);
  expect(JSON.stringify(slot.inspection.navigateCalls)).toContain("parent-thread");

  // Click ← Subagents to return to the list
  fireEvent.click(slot.getByRole("button", { name: "← Subagents" }));
  expect(await slot.findByRole("group", { name: "Active subagents" })).toBeTruthy();
});

it("disables Detach subagent while a run is still starting and shows error alerts on failed runs", async () => {
  const app = await loadPluginApp(() => import("../app.tsx"));
  const slot = renderSlot(
    tabComponent(app),
    { threadId: "origin", environment: null, params: null },
    {
      rpc: {
        list: () => ({
          runs: [
            makeRun({
              id: "starting-run",
              title: "Verify rate-limiter fallback",
              threadId: null,
              status: "starting",
            }),
            makeRun({
              id: "failed-run",
              title: "Run legacy cookie suite",
              threadId: "failed-thread",
              status: "timed-out",
              error: "Subagent timeout exceeded (600s).",
            }),
          ],
        }),
      },
    },
  );
  cleanups.push(() => slot.lifecycle.unmount());

  fireEvent.click(await slot.findByRole("button", { name: /Verify rate-limiter fallback/ }));
  expect((await slot.findByRole("button", { name: "Detach subagent" })).hasAttribute("disabled")).toBe(true);
  expect(slot.getByRole("status").textContent).toContain("Starting worker thread…");

  fireEvent.click(slot.getByRole("button", { name: "← Subagents" }));
  fireEvent.click(await slot.findByRole("button", { name: /Run legacy cookie suite/ }));
  expect((await slot.findByRole("alert")).textContent).toBe("Subagent timeout exceeded (600s).");
});

it("groups queued runs under Active with queue positions and shows queued detail copy", async () => {
  const app = await loadPluginApp(() => import("../app.tsx"));
  const slot = renderSlot(
    tabComponent(app),
    { threadId: "origin", environment: null, params: null },
    {
      rpc: {
        list: () => ({
          runs: [
            makeRun({
              id: "queued-1",
              title: "Review middleware",
              threadId: null,
              status: "queued",
              queuedAt: 100,
              createdAt: 100,
            }),
            makeRun({
              id: "queued-2",
              title: "Review auth tests",
              threadId: null,
              status: "queued",
              queuedAt: 200,
              createdAt: 200,
            }),
            makeRun({
              id: "queued-resume",
              title: "Continue schema audit",
              threadId: "existing-thread",
              status: "queued",
              queuedAt: 300,
              createdAt: 300,
              pendingResume: { previous: "timed-out", message: "Finish up", baselineSeq: null, phase: "queued", restored: false },
            }),
          ],
        }),
      },
    },
  );
  cleanups.push(() => slot.lifecycle.unmount());

  const activeGroup = await slot.findByRole("group", { name: "Active subagents" });
  expect(activeGroup.textContent).toContain("Queued #1");
  expect(activeGroup.textContent).toContain("Queued #2");

  fireEvent.click(await slot.findByRole("button", { name: /Review middleware/ }));
  expect((await slot.findByRole("button", { name: "Detach subagent" })).hasAttribute("disabled")).toBe(true);
  expect(slot.getByRole("status").textContent).toContain("Queued. It starts when a running subagent");

  fireEvent.click(slot.getByRole("button", { name: "← Subagents" }));
  fireEvent.click(await slot.findByRole("button", { name: /Continue schema audit/ }));
  expect((await slot.findByRole("button", { name: "Detach subagent" })).hasAttribute("disabled")).toBe(false);
  expect(slot.getByText(/Queued to resume/)).toBeTruthy();
  expect((await slot.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("existing-thread");
});

it("renders accurate terminal no-transcript copy, server queuePosition, and historical previous-attempt error on queued resumes", async () => {
  const app = await loadPluginApp(() => import("../app.tsx"));
  const slot = renderSlot(
    tabComponent(app),
    { threadId: "origin", environment: null, params: null },
    {
      rpc: {
        list: () => ({
          runs: [
            makeRun({
              id: "killed-queued",
              title: "Cancelled before start",
              threadId: null,
              status: "killed",
              error: "Cancelled.",
            }),
            makeRun({
              id: "queued-nested",
              title: "Nested child",
              threadId: null,
              status: "queued",
              queuePosition: 4,
            }),
            makeRun({
              id: "queued-resume-err",
              title: "Retrying audit",
              threadId: "existing-thread",
              status: "queued",
              error: "Timed out earlier.",
              pendingResume: { previous: "timed-out", message: "Continue", baselineSeq: null, phase: "queued", restored: false },
            }),
          ],
        }),
      },
    },
  );
  cleanups.push(() => slot.lifecycle.unmount());

  expect((await slot.findByRole("group", { name: "Active subagents" })).textContent).toContain("Queued #4");

  fireEvent.click(await slot.findByRole("button", { name: /Cancelled before start/ }));
  expect(slot.getByRole("status").textContent).toContain("Stopped before a worker thread started.");
  expect(slot.getByRole("status").textContent).not.toContain("Starting worker thread");

  fireEvent.click(slot.getByRole("button", { name: "← Subagents" }));
  fireEvent.click(await slot.findByRole("button", { name: /Retrying audit/ }));
  expect(slot.queryByRole("alert")).toBeNull();
  expect(slot.getByText(/Previous attempt: Timed out earlier\./)).toBeTruthy();
});

it("groups batch members under a batch header and displays workspace and execution metadata in detail view", async () => {
  const app = await loadPluginApp(() => import("../app.tsx"));
  const batchId = "0b9c1111-2222-3333-4444-555566667777";
  const slot = renderSlot(
    tabComponent(app),
    { threadId: "origin", environment: null, params: null },
    {
      rpc: {
        list: () => ({
          runs: [
            makeRun({
              id: "m1",
              title: "Security lens",
              threadId: "thr-m1",
              status: "completed",
              batchId,
              batchIndex: 0,
            }),
            makeRun({
              id: "m2",
              title: "Perf lens",
              threadId: "thr-m2",
              status: "running",
              batchId,
              batchIndex: 1,
              providerId: "codex",
              model: "openai/gpt-6.2-astra",
              requestedModel: "gpt-6.2-astra",
              executionNotes: ['Dropped service tier "fast": pi does not support service tiers.'],
              launch: {
                projectId: "proj",
                environmentId: "env-1",
                permissionMode: "accept-edits",
                serviceTier: null,
                target: { type: "worktree", hostId: "host-1", baseBranch: "main" },
              },
              workspace: {
                mode: "worktree",
                requestedPath: null,
                baseBranch: "main",
                hostId: "host-1",
                environmentId: "env-wt",
                path: "/tmp/wt-perf",
                branchName: "bb/perf-lens",
                releasedAt: null,
                releasePending: false,
                retentionDeferredAt: null,
              },
            }),
          ],
          batches: [
            {
              id: batchId,
              ownerThreadId: "origin",
              rootThreadId: "origin",
              title: "PR review panel",
              memberIds: ["m1", "m2"],
              createdAt: Date.now() - 30_000,
              state: "open",
              readyAt: null,
              deliveredAt: null,
              deliveredTo: null,
              memberOutcomes: null,
              envelopeDigest: null,
              deliveryAttempts: 0,
              lastError: null,
            },
          ],
        }),
      },
    },
  );
  cleanups.push(() => slot.lifecycle.unmount());

  const batchGroup = await slot.findByRole("group", { name: "Batch: PR review panel" });
  expect(batchGroup.textContent).toContain("PR review panel");
  expect(batchGroup.textContent).toContain("1 of 2 settled");

  fireEvent.click(await slot.findByRole("button", { name: /Perf lens/ }));
  expect(slot.getByText("Worktree · bb/perf-lens")).toBeTruthy();
  expect(slot.getByText("Permission: accept-edits")).toBeTruthy();
  expect(slot.getByText("Requested: gpt-6.2-astra")).toBeTruthy();
  expect(slot.getByText(/Dropped service tier/)).toBeTruthy();
});
