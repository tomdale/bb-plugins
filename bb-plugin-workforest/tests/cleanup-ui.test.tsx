// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { CleanupRunResult, CleanupStatus } from "../contracts.js";
import {
  cleanupSummaryText,
  deriveCleanupView,
  filterOrphans,
  rowPreviewFromResult,
  summarizeRunResult,
} from "../ui/cleanup-model.js";
import { bootstrap, detail, emptyCleanupStatus, entry } from "./fixtures.js";

const DAY_MS = 86_400_000;

let app: Awaited<ReturnType<typeof loadPluginApp>>;
beforeAll(async () => {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  });
  app = await loadPluginApp(() => import("../app.js"));
});
afterEach(cleanup);

function makeRichStatus(now = Date.now()): CleanupStatus {
  return {
    ...emptyCleanupStatus,
    reviews: [
      {
        selector: "api#100",
        owner: "acme",
        repo: "api",
        prNumber: 100,
        path: "/work/Reviews/api/pr-100",
        branch: "feat/old-review",
        createdAtMs: now - 12 * DAY_MS,
        inUse: false,
        queuedDueAt: null,
      },
      {
        selector: "api#101",
        owner: "acme",
        repo: "api",
        prNumber: 101,
        path: "/work/Reviews/api/pr-101",
        branch: "feat/live-review",
        createdAtMs: now - 15 * DAY_MS,
        inUse: true,
        queuedDueAt: null,
      },
    ],
    entries: [
      {
        selector: "app/dirty-branch",
        kind: "worktree",
        type: "worktree",
        groupName: "app",
        changeName: "dirty-branch",
        path: "/work/app/dirty-branch",
        state: "ready",
        modifiedAtMs: now - 10 * DAY_MS,
        inUse: false,
        protectedReason: null,
        queuedDueAt: now + 3_000_000,
        lastBlocker: "Uncommitted changes in app",
      },
      {
        selector: "app/old-worktree",
        kind: "worktree",
        type: "worktree",
        groupName: "app",
        changeName: "old-worktree",
        path: "/work/app/old-worktree",
        state: "ready",
        modifiedAtMs: now - 14 * DAY_MS,
        inUse: false,
        protectedReason: null,
        queuedDueAt: null,
        lastBlocker: null,
      },
      {
        selector: "stack/old-workspace",
        kind: "workspace",
        type: "template-workspace",
        groupName: "stack",
        changeName: "old-workspace",
        path: "/work/Workspaces/stack/old-workspace",
        state: "ready",
        modifiedAtMs: now - 9 * DAY_MS,
        inUse: false,
        protectedReason: null,
        queuedDueAt: null,
        lastBlocker: null,
      },
      {
        selector: "app/main",
        kind: "worktree",
        type: "worktree",
        groupName: "app",
        changeName: "main",
        path: "/work/app/main",
        state: "ready",
        modifiedAtMs: now - 30 * DAY_MS,
        inUse: false,
        protectedReason: "default-branch",
        queuedDueAt: null,
        lastBlocker: null,
      },
      {
        selector: "app/fresh-worktree",
        kind: "worktree",
        type: "worktree",
        groupName: "app",
        changeName: "fresh-worktree",
        path: "/work/app/fresh-worktree",
        state: "ready",
        modifiedAtMs: now - 2 * DAY_MS,
        inUse: false,
        protectedReason: null,
        queuedDueAt: null,
        lastBlocker: null,
      },
    ],
    queue: [
      {
        hostId: "h1",
        path: "/work/app/dirty-branch",
        kind: "worktree",
        selector: "app/dirty-branch",
        source: "thread.archived",
        dueAt: now + 3_000_000,
        attempts: 0,
        blockedAttempts: 2,
        lastError: "Uncommitted changes in app",
        createdAt: now - 2 * DAY_MS,
        updatedAt: now - 600_000,
      },
      {
        hostId: "h1",
        path: "/work/Reviews/front/pr-205",
        kind: "review",
        selector: "front#205",
        source: "thread.archived",
        dueAt: now + 600_000,
        attempts: 0,
        blockedAttempts: 0,
        lastError: null,
        createdAt: now - 300_000,
        updatedAt: now - 300_000,
      },
    ],
    history: [
      {
        id: 12,
        hostId: "h1",
        path: "/work/Reviews/api/pr-99",
        kind: "review",
        selector: "api#99",
        outcome: "deleted",
        detail: "thread.archived",
        finishedAt: now - 3_600_000,
      },
      {
        id: 11,
        hostId: "h1",
        path: "/work/app/abandoned",
        kind: "worktree",
        selector: "app/abandoned",
        outcome: "expired-blocked",
        detail: "Branch feature/abandoned is not merged",
        finishedAt: now - 2 * DAY_MS,
      },
    ],
  };
}

const baseHandlers = {
  bootstrap: () => bootstrap,
  inventory: () => ({ workspaces: [], repositories: [entry] }),
  jobs: () => [],
  detail: () => detail,
  templates: () => [],
};

describe("cleanup view model", () => {
  it("classifies blocked, queued, and aged orphans while excluding protected and young checkouts", () => {
    const now = 1_700_000_000_000;
    const view = deriveCleanupView(makeRichStatus(now), now);
    expect(view.blocked.map((item) => item.item.selector)).toEqual([
      "app/dirty-branch",
    ]);
    expect(view.queued.map((item) => item.item.selector)).toEqual([
      "front#205",
    ]);
    expect(view.orphans.map((item) => item.selector)).toEqual([
      "app/old-worktree",
      "api#100",
      "stack/old-workspace",
    ]);
    expect(view.defaultTab).toBe("blocked");
    expect(cleanupSummaryText(view)).toBe("1 blocked, 1 queued, 3 orphans");
    expect(
      filterOrphans(view.orphans, "workspace", "").map((item) => item.selector),
    ).toEqual(["stack/old-workspace"]);
  });

  it("summarizes dry-run and live results cleanly", () => {
    const preview: CleanupRunResult = {
      hostId: "h1",
      dryRun: true,
      deleted: [
        {
          kind: "worktree",
          selector: "app/old-worktree",
          path: "/work/app/old-worktree",
          source: "orphan-sweep",
        },
      ],
      blocked: [
        {
          kind: "workspace",
          selector: "stack/old-workspace",
          path: "/work/Workspaces/stack/old-workspace",
          blockers: ["Branch is unmerged"],
        },
      ],
      skippedInUse: [],
      skippedProtected: [],
      alreadyRemoved: [],
      errors: [],
    };
    expect(summarizeRunResult(preview)).toBe("1 ready to delete, 1 blocked");
    expect(rowPreviewFromResult(preview, "app/old-worktree")).toEqual({
      tone: "safe",
      text: "Safe to delete",
    });
    expect(rowPreviewFromResult(preview, "stack/old-workspace")).toEqual({
      tone: "blocked",
      text: "Branch is unmerged",
    });
  });
});

describe("CleanupSection UI", () => {
  it("auto-expands on blocked/queued items, shows blocker reasons, and navigates to checkout detail", async () => {
    const richStatus = makeRichStatus();
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "h1" },
      {
        rpc: {
          ...baseHandlers,
          cleanupStatus: () => richStatus,
        },
      },
    );

    await slot.findByText("Uncommitted changes in app");
    fireEvent.click(slot.getByRole("button", { name: "app/dirty-branch" }));
    expect(JSON.stringify(slot.inspection.navigateCalls)).toContain(
      "h1/app/dirty-branch",
    );

    // Switch to Queued and History tabs.
    fireEvent.click(slot.getByRole("tab", { name: /Queued/ }));
    await slot.findByText("front#205");
    expect(slot.getByText("After thread archive")).toBeTruthy();

    fireEvent.click(slot.getByRole("tab", { name: /History/ }));
    await slot.findByText("api#99");
    expect(slot.getByText("Retry expired")).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("stays collapsed when only orphans exist, previews with explicit kinds, and requires confirmation before deleting", async () => {
    const now = Date.now();
    const orphansOnly: CleanupStatus = {
      ...makeRichStatus(now),
      queue: [],
      entries: makeRichStatus(now).entries.filter(
        (item) => item.selector !== "app/dirty-branch",
      ),
    };
    const runCalls: unknown[] = [];
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "h1" },
      {
        rpc: {
          ...baseHandlers,
          cleanupStatus: () => orphansOnly,
          runCleanup: (input: unknown) => {
            runCalls.push(input);
            const params = input as { dryRun?: boolean };
            return {
              hostId: "h1",
              dryRun: Boolean(params.dryRun),
              deleted: [
                {
                  kind: "worktree",
                  selector: "app/old-worktree",
                  path: "/work/app/old-worktree",
                  source: "orphan-sweep",
                },
              ],
              blocked: [
                {
                  kind: "workspace",
                  selector: "stack/old-workspace",
                  path: "/work/Workspaces/stack/old-workspace",
                  blockers: ["Unmerged branch feat/stack"],
                },
              ],
              skippedInUse: [],
              skippedProtected: [],
              alreadyRemoved: [],
              errors: [],
            } satisfies CleanupRunResult;
          },
        },
      },
    );

    await slot.findByText("3 orphans");
    const toggle = slot.getByRole("button", { name: /Cleanup/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("3 orphans");

    fireEvent.click(toggle);
    await slot.findByRole("button", { name: "app/old-worktree" });

    // Batch preview passes explicit kinds and dryRun: true.
    fireEvent.click(slot.getByRole("button", { name: "Preview" }));
    await slot.findByText("Preview results");
    expect(
      slot.getAllByText(/Unmerged branch feat\/stack/).length,
    ).toBeGreaterThan(0);
    expect(runCalls[0]).toEqual({
      hostId: "h1",
      dryRun: true,
      includeOrphans: true,
      kinds: ["review", "worktree", "workspace"],
    });

    // Clicking Clean up on a single orphan opens a confirmation dialog first (no immediate delete).
    fireEvent.click(
      slot.getByRole("button", { name: "Clean up app/old-worktree" }),
    );
    await screen.findByText("Clean up app/old-worktree");
    expect(
      screen.getByText(/non-forced safety checks on every worktree/i),
    ).toBeTruthy();
    expect(screen.queryByText(/--force/)).toBeNull();
    expect(runCalls).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Delete checkout" }));
    await waitFor(() => expect(runCalls).toHaveLength(2));
    expect(runCalls[1]).toEqual({
      hostId: "h1",
      dryRun: false,
      includeOrphans: true,
      allUnused: true,
      kinds: ["worktree"],
      selector: "app/old-worktree",
    });
    slot.lifecycle.unmount();
  });

  it("previews and retries a blocked checkout using forceDue and explicit kind and selector", async () => {
    const richStatus = makeRichStatus();
    const runCalls: unknown[] = [];
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "h1" },
      {
        rpc: {
          ...baseHandlers,
          cleanupStatus: () => richStatus,
          runCleanup: (input: unknown) => {
            runCalls.push(input);
            const params = input as { dryRun?: boolean };
            return {
              hostId: "h1",
              dryRun: Boolean(params.dryRun),
              deleted: [],
              blocked: [
                {
                  kind: "worktree",
                  selector: "app/dirty-branch",
                  path: "/work/app/dirty-branch",
                  blockers: ["Working tree has 2 modified files"],
                },
              ],
              skippedInUse: [],
              skippedProtected: [],
              alreadyRemoved: [],
              errors: [],
            } satisfies CleanupRunResult;
          },
        },
      },
    );

    await slot.findByText("Uncommitted changes in app");
    fireEvent.click(
      slot.getByRole("button", { name: "Preview app/dirty-branch" }),
    );
    await slot.findByText("Working tree has 2 modified files");
    expect(runCalls[0]).toEqual({
      hostId: "h1",
      dryRun: true,
      forceDue: true,
      kinds: ["worktree"],
      selector: "app/dirty-branch",
    });

    fireEvent.click(
      slot.getByRole("button", { name: "Retry app/dirty-branch" }),
    );
    await screen.findByText("Retry cleanup for app/dirty-branch");
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() => expect(runCalls).toHaveLength(2));
    expect(runCalls[1]).toEqual({
      hostId: "h1",
      dryRun: false,
      forceDue: true,
      kinds: ["worktree"],
      selector: "app/dirty-branch",
    });
    slot.lifecycle.unmount();
  });

  it("paginates and filters large orphan lists without burying checkouts", async () => {
    const now = Date.now();
    const manyOrphans: CleanupStatus = {
      ...emptyCleanupStatus,
      entries: Array.from({ length: 12 }, (_, index) => ({
        selector: `repo/orphan-${String(index).padStart(2, "0")}`,
        kind: "worktree" as const,
        type: "worktree" as const,
        groupName: "repo",
        changeName: `orphan-${String(index).padStart(2, "0")}`,
        path: `/work/repo/orphan-${index}`,
        state: "ready",
        modifiedAtMs: now - (30 - index) * DAY_MS,
        inUse: false,
        protectedReason: null,
        queuedDueAt: null,
        lastBlocker: null,
      })),
    };
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "h1" },
      {
        rpc: {
          ...baseHandlers,
          cleanupStatus: () => manyOrphans,
        },
      },
    );

    await slot.findByText("12 orphans");
    const toggle = slot.getByRole("button", { name: /Cleanup/ });
    fireEvent.click(toggle);
    await slot.findByRole("button", { name: "repo/orphan-00" });
    expect(slot.queryByRole("button", { name: "repo/orphan-11" })).toBeNull();

    fireEvent.click(slot.getByRole("button", { name: "Show 4 more" }));
    expect(slot.getByRole("button", { name: "repo/orphan-11" })).toBeTruthy();

    fireEvent.change(slot.getByRole("textbox", { name: "Filter orphans" }), {
      target: { value: "orphan-11" },
    });
    expect(slot.queryByRole("button", { name: "repo/orphan-00" })).toBeNull();
    expect(slot.getByRole("button", { name: "repo/orphan-11" })).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("keeps checkouts usable when cleanupStatus fails", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "h1" },
      {
        rpc: {
          ...baseHandlers,
          cleanupStatus: () => {
            throw new Error("Host unavailable for cleanup");
          },
        },
      },
    );

    await slot.findByRole("button", { name: /fix-auth/ });
    await slot.findByText("Status unavailable");
    const toggle = slot.getByRole("button", { name: /Cleanup/ });
    expect(toggle.textContent).toContain("Status unavailable");
    fireEvent.click(toggle);
    await slot.findByText("Host unavailable for cleanup");
    slot.lifecycle.unmount();
  });
});
