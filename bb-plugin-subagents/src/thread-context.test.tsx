// @vitest-environment jsdom
import { useState } from "react";
import { fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Run } from "./contracts.ts";
import { SubagentsPanel } from "./panel.tsx";
import { makeRun } from "./run-fixture.ts";

const app = await loadPluginApp(() => import("../app.tsx"));
const [item] = app.threadContextItems;
if (item?.card?.kind !== "section" || !item.banner) throw new Error("Expected a context card and banner");
const Card = item.card.component;
const { summary: Summary, details: Details, action: Action, useVisible } = item.banner;
if (!Details || !Action || !useVisible) throw new Error("Expected banner details, action and visibility");

const thread = { threadId: "origin", projectId: "project", environment: null };
const openTab = { method: "openTab", options: { tab: { id: "subagents", context: { kind: "thread" }, availability: "action" } } };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function cardRows(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-thread-context-card-row]"));
}

it("registers a related context section and banner, with no legacy header action or Info section", () => {
  expect(item).toMatchObject({ id: "subagents", group: "1_related", order: 30, banner: { title: "Subagents" } });
  expect(app.tabs).toMatchObject([{ id: "subagents", availability: "action", icon: "Bot" }]);
  expect(app.threadActions).toEqual([]);
  expect(app.threadInfoSections).toEqual([]);
});

it("hides the empty card, then lists working, queued and newest settled runs with a four-row limit", async () => {
  let runs: Run[] = [];
  const slot = renderSlot({ component: Card }, thread, { rpc: { list: () => ({ runs }) } });
  cleanups.push(slot.lifecycle.unmount);
  expect(slot.container.innerHTML).toBe("");

  const now = Date.now();
  runs = [
    makeRun({ id: "stopped", title: "Stopped run", status: "killed", createdAt: now - 120_000 }),
    makeRun({ id: "shallow", title: "Shallow run", status: "queued", createdAt: now - 100_000 }),
    makeRun({ id: "deep", title: "Deep run", status: "queued", depth: 2 }),
    makeRun({ id: "timed-out", title: "Timeout run", status: "timed-out", createdAt: now - 60_000 }),
    makeRun({ id: "completed", title: "Completed run", status: "completed", createdAt: now - 125_000 }),
    makeRun({ id: "wrapping", title: "Wrapping run", status: "winding-down", createdAt: now - 1 }),
    makeRun({ id: "running", title: "Running run", createdAt: now - 125_000 }),
    makeRun({ id: "starting", title: "Starting run", status: "starting", createdAt: now }),
    makeRun({ id: "failed", title: "Failed run", status: "failed", createdAt: now - 180_000 }),
  ];
  await slot.behavior.emitRealtime("changed", { threadId: thread.threadId });
  const summary = await slot.findByText("3 running · 2 queued");
  expect(summary.tagName).toBe("SPAN");
  expect(summary.className).toContain("text-xs");
  expect(summary.className).toContain("leading-5");
  expect(summary.className).toContain("tabular-nums");
  const openButton = slot.getByRole("button", { name: "Open Subagents" });
  expect(openButton.className).toContain("-my-0.5");
  expect(openButton.className).toContain("size-6");
  expect(openButton.querySelector('[data-icon="ExternalLink"]')).toBeTruthy();
  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(openButton);
  expect((await slot.findByRole("tooltip")).textContent).toBe("Open Subagents");
  fireEvent.blur(openButton);
  expect(slot.getByRole("heading").textContent).toBe("Subagents9");
  expect(slot.getByRole("list").getAttribute("data-limit")).toBe("4");
  const rows = cardRows(slot.container);
  expect(rows.map(row => row.textContent)).toEqual([
    "Starting runStartingClaude Opus 4.6", "Wrapping runWrapping upClaude Opus 4.6", "Running run2mClaude Opus 4.6",
    "Deep run#1Claude Opus 4.6", "Shallow run#2Claude Opus 4.6", "Timeout runTimed outClaude Opus 4.6",
    "Stopped runStoppedClaude Opus 4.6", "Completed run2mClaude Opus 4.6", "Failed runFailedClaude Opus 4.6",
  ]);
  expect(rows.every(row => row.querySelector('[data-provider-id="pi"]'))).toBe(true);
  expect(slot.queryByText("High")).toBeNull();
  expect(rows.slice(0, 3).every(row => row.querySelector('[data-thread-status-glyph="runtime"][data-size="compact"]'))).toBe(true);
  expect(rows.slice(3).map(row => row.querySelector("span[data-icon]")?.getAttribute("data-icon"))).toEqual([
    "Clock", "Clock", "CircleX", "Square", "Check", "CircleX",
  ]);
  expect(rows[0]?.getAttribute("title")).toBeNull();
  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(rows[0]!);
  const startTip = await slot.findByRole("tooltip");
  expect(startTip.textContent).toContain("Starting run");
  expect(startTip.textContent).toContain("Verified 12 of 14 mutating API routes.");
  expect(startTip.textContent).toContain("Claude Opus 4.6");
  expect(startTip.textContent).toContain("High");
  expect(startTip.textContent).toContain("Starting");
  fireEvent.blur(rows[0]!);

  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(rows[3]!);
  const queuedTip = await slot.findByRole("tooltip");
  expect(queuedTip.textContent).toContain("Deep run");
  expect(queuedTip.textContent).toContain("Queued #1");
  fireEvent.blur(rows[3]!);

  runs = runs.filter(run => run.status === "completed");
  await slot.behavior.emitRealtime("changed", { threadId: thread.threadId });
  expect(slot.queryByText(/running ·/)).toBeNull();
  expect(cardRows(slot.container)).toHaveLength(1);
});

it("shows minimal harness icon and model name per row with catalog, brand-prefix, and missing-field fallbacks", async () => {
  const now = Date.now();
  const runs: Run[] = [
    makeRun({
      id: "pi-sol",
      title: "Audit CSRF middleware",
      providerId: "pi",
      model: "vercel-ai-gateway/openai/gpt-6.1-sol",
      reasoningLevel: "high",
      createdAt: now - 60_000,
    }),
    makeRun({
      id: "claude-code-opus",
      title: "Check OAuth state",
      providerId: "claude-code",
      model: "claude-opus-4-6",
      reasoningLevel: "medium",
      createdAt: now - 120_000,
    }),
    makeRun({
      id: "codex-default",
      title: "Run cookie suite",
      providerId: "codex",
      model: null,
      reasoningLevel: "low",
      createdAt: now - 180_000,
    }),
    makeRun({
      id: "legacy",
      title: "Legacy run",
      providerId: null,
      model: null,
      reasoningLevel: null,
      createdAt: now - 240_000,
    }),
  ];
  const slot = renderSlot({ component: Card }, thread, {
    rpc: { list: () => ({ runs }) },
    providers: {
      providers: [
        { id: "pi", displayName: "Pi" } as never,
        { id: "claude-code", displayName: "Claude Code", strings: { brandPrefix: "Claude " } } as never,
        { id: "codex", displayName: "Codex" } as never,
      ],
    },
    sdk: {
      system: {
        executionOptions: async ({ providerId }: { providerId: string }) =>
          providerId === "pi"
            ? {
                models: [{ id: "sol", model: "vercel-ai-gateway/openai/gpt-6.1-sol", displayName: "GPT-6.1 Sol" }],
                selectedOnlyModels: [],
              }
            : { models: [], selectedOnlyModels: [] },
      },
    } as never,
  });
  cleanups.push(slot.lifecycle.unmount);

  await slot.findByText("GPT-6.1 Sol");
  const rows = cardRows(slot.container);
  expect(rows).toHaveLength(4);

  // Pi + catalog display name, no reasoning level
  expect(rows[0]?.querySelector('[data-provider-id="pi"]')?.getAttribute("aria-label")).toBe("Pi");
  expect(rows[0]?.textContent).toContain("GPT-6.1 Sol");

  // Brand prefix stripped for Claude Code
  expect(rows[1]?.querySelector('[data-provider-id="claude-code"]')?.getAttribute("aria-label")).toBe("Claude Code");
  expect(rows[1]?.textContent).toContain("Opus 4.6");
  expect(rows[1]?.textContent).not.toContain("Claude Opus 4.6");

  // Provider-only fallback shows provider displayName without duplicating icon aria-label
  expect(rows[2]?.querySelector('[data-provider-id="codex"]')?.getAttribute("aria-label")).toBeNull();
  expect(rows[2]?.textContent).toContain("Codex");
  expect(rows[2]?.textContent).not.toContain("Default model");

  // Missing provider and model omits the execution line entirely
  expect(rows[3]?.querySelector("[data-provider-id]")).toBeNull();
  expect(rows[3]?.textContent).toBe("Legacy run4m");

  // Reasoning levels stay out of the compact context card until hovered/focused
  expect(slot.queryByText("High")).toBeNull();
  expect(slot.queryByText("Medium")).toBeNull();
  expect(slot.queryByText("Low")).toBeNull();

  // Hint tooltip reveals full title, status summary, model, and reasoning level
  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(rows[0]!);
  const solTip = await slot.findByRole("tooltip");
  expect(solTip.textContent).toContain("Audit CSRF middleware");
  expect(solTip.textContent).toContain("Verified 12 of 14 mutating API routes.");
  expect(solTip.textContent).toContain("GPT-6.1 Sol");
  expect(solTip.textContent).toContain("High");
  expect(solTip.textContent).toContain("Running");
  fireEvent.blur(rows[0]!);

  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(rows[1]!);
  const opusTip = await slot.findByRole("tooltip");
  expect(opusTip.textContent).toContain("Opus 4.6");
  expect(opusTip.textContent).toContain("Medium");
  fireEvent.blur(rows[1]!);

  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(rows[3]!);
  const legacyTip = await slot.findByRole("tooltip");
  expect(legacyTip.textContent).toContain("Legacy run");
  expect(legacyTip.textContent).toContain("Verified 12 of 14 mutating API routes.");
  expect(legacyTip.textContent).toContain("Running");
  fireEvent.blur(rows[3]!);
});

it("omits a duplicate summary line in the row tooltip when summary falls back to the title", async () => {
  const runs: Run[] = [
    makeRun({
      id: "empty-summary",
      title: "Inspect lockfile",
      statusSummary: "",
      output: "",
      error: null,
      task: "",
      reasoningLevel: "xhigh",
    }),
  ];
  const slot = renderSlot({ component: Card }, thread, { rpc: { list: () => ({ runs }) } });
  cleanups.push(slot.lifecycle.unmount);

  const [row] = await vi.waitFor(() => {
    const rows = cardRows(slot.container);
    expect(rows).toHaveLength(1);
    return rows;
  });
  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(row!);
  const tip = await slot.findByRole("tooltip");
  expect(tip.textContent?.match(/Inspect lockfile/g)).toHaveLength(1);
  expect(tip.textContent).toContain("Extra High");
  fireEvent.blur(row!);
});

it("opens the same parameterless tab for deep links and the list, and consumes each selection once", async () => {
  const runs = [
    makeRun({ id: "first", title: "First run", threadId: "worker-1" }),
    makeRun({ id: "second", title: "Second run", threadId: "worker-2" }),
  ];
  function View({ panelOpen }: { panelOpen: boolean }) {
    return <><Card {...thread} />{panelOpen && <SubagentsPanel {...thread} />}</>;
  }
  const list = vi.fn(() => ({ runs }));
  const slot = renderSlot({ component: View }, { panelOpen: false }, {
    rpc: { list },
    experimental_panel: { openTab: () => true },
  });
  cleanups.push(slot.lifecycle.unmount);
  const [first, second] = await vi.waitFor(() => {
    const rows = cardRows(slot.container);
    expect(rows).toHaveLength(2);
    return rows;
  });
  fireEvent.click(first!);
  slot.lifecycle.rerender(<View panelOpen />);
  expect((await slot.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("worker-1");
  expect(list).toHaveBeenCalledTimes(1);

  fireEvent.click(slot.getByRole("button", { name: "← Subagents" }));
  expect(slot.queryByTestId("bb-thread-chat")).toBeNull();
  expect(slot.getByRole("group", { name: "Active subagents" })).toBeTruthy();
  fireEvent.click(second!);
  expect(slot.getByTestId("bb-thread-chat").getAttribute("data-thread-id")).toBe("worker-2");
  fireEvent.click(slot.getByRole("button", { name: "Open Subagents" }));
  expect(slot.queryByTestId("bb-thread-chat")).toBeNull();
  expect(slot.getByRole("group", { name: "Active subagents" })).toBeTruthy();
  expect(slot.inspection.experimental_panelCalls).toEqual([openTab, openTab, openTab]);
});

it("shows the banner only for active runs, wires disclosure refs, and opens an active run from details", async () => {
  let runs: Run[] = [];
  const running = makeRun({ id: "active", title: "Active run", threadId: "active-worker", providerId: "codex", model: "gpt-5.4" });
  const queued = makeRun({ id: "queued", title: "Queued run", status: "queued", threadId: null, providerId: "pi", model: "claude-haiku-4-5" });
  const done = makeRun({ id: "done", title: "Done run", status: "completed" });
  const toggleRef = vi.fn();
  const collapseRef = vi.fn();
  const toggle = vi.fn();
  function View() {
    const visible = useVisible!(thread);
    const [isExpanded, setExpanded] = useState(false);
    const props = {
      ...thread, segments: [], isExpanded, toggleRef, collapseRef,
      onToggle: () => { toggle(); setExpanded(value => !value); },
    };
    const BannerAction = Action!;
    const BannerDetails = Details!;
    return <>
      {visible && <><Summary {...props} /><BannerAction {...props} /><BannerDetails {...props} /></>}
      <SubagentsPanel {...thread} />
    </>;
  }
  const slot = renderSlot({ component: View }, {}, {
    rpc: { list: () => ({ runs }) }, experimental_panel: { openTab: () => true },
  });
  cleanups.push(slot.lifecycle.unmount);
  expect(toggleRef).not.toHaveBeenCalled();
  async function setRuns(...next: Run[]) {
    runs = next;
    await slot.behavior.emitRealtime("changed", { threadId: thread.threadId });
  }
  await setRuns(done);
  expect(toggleRef).not.toHaveBeenCalled();
  await setRuns(done, queued);
  expect(slot.getByRole("button", { name: "1 queued" })).toBeTruthy();
  await setRuns(done, running);
  expect(slot.getByRole("button", { name: "1 running" })).toBeTruthy();
  await setRuns(done, queued, running);
  const summary = slot.getByRole("button", { name: "1 running · 1 queued" });
  expect(summary.querySelector('[data-icon="Bot"]')).toBeTruthy();
  expect(toggleRef).toHaveBeenCalledWith(summary);
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByRole("list", { name: "Active subagents" })).toBeNull();
  fireEvent.click(summary);
  expect(summary.getAttribute("aria-expanded")).toBe("true");
  const collapse = slot.getByRole("button", { name: "Collapse subagents" });
  expect(collapseRef).toHaveBeenCalledWith(collapse);
  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(collapse);
  expect((await slot.findByRole("tooltip")).textContent).toBe("Collapse subagents");
  fireEvent.blur(collapse);
  const detailRows = cardRows(slot.container);
  expect(detailRows.map(row => row.textContent)).toEqual([
    expect.stringContaining("Active run"), "Queued run#1Claude Haiku 4.5",
  ]);
  expect(detailRows[0]?.querySelector('[data-provider-id="codex"]')).toBeTruthy();
  expect(detailRows[0]?.textContent).toContain("GPT-5.4");
  expect(detailRows[1]?.querySelector('[data-provider-id="pi"]')).toBeTruthy();
  fireEvent.click(detailRows[0]!);
  expect(slot.getByTestId("bb-thread-chat").getAttribute("data-thread-id")).toBe("active-worker");
  fireEvent.click(slot.getByRole("button", { name: "Open Subagents" }));
  expect(slot.queryByTestId("bb-thread-chat")).toBeNull();
  expect(slot.inspection.experimental_panelCalls).toEqual([openTab, openTab]);
  fireEvent.click(collapse);
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  expect(toggle).toHaveBeenCalledTimes(2);
  await setRuns(done);
  expect(slot.queryByRole("button", { name: "1 running · 1 queued" })).toBeNull();
});
