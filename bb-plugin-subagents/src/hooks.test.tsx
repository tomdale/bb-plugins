// @vitest-environment jsdom
import { act } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Run } from "./contracts.ts";
import { useRuns } from "./hooks.ts";
import { makeRun } from "./run-fixture.ts";

function Runs({ threadId }: { threadId: string }) {
  const { runs } = useRuns(threadId);
  return <div>{runs.map(run => run.title).join(", ")}</div>;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

it("shares the cache by thread and refreshes only matching subscribers (or all when no thread is supplied)", async () => {
  const list = vi.fn(({ threadId }) => ({ runs: [makeRun({ title: threadId })] }));
  function View() {
    return <><Runs threadId="one" /><Runs threadId="one" /><Runs threadId="two" /></>;
  }
  const slot = renderSlot({ component: View }, {}, { rpc: { list } });
  cleanups.push(slot.lifecycle.unmount);
  expect(await slot.findAllByText("one")).toHaveLength(2);
  expect(slot.getByText("two")).toBeTruthy();
  expect(list.mock.calls).toEqual([[{ threadId: "one" }], [{ threadId: "two" }]]);

  list.mockClear();
  await slot.behavior.emitRealtime("changed", { threadId: "unrelated" });
  expect(list).not.toHaveBeenCalled();
  list.mockImplementation(({ threadId }) => ({ runs: [makeRun({ title: `${threadId} updated` })] }));
  await slot.behavior.emitRealtime("changed", { threadId: "one" });
  expect(list.mock.calls).toEqual([[{ threadId: "one" }]]);
  expect(slot.getAllByText("one updated")).toHaveLength(2);
  expect(slot.getByText("two")).toBeTruthy();
  list.mockClear();
  await slot.behavior.emitRealtime("changed", null);
  expect(list.mock.calls).toEqual([[{ threadId: "one" }], [{ threadId: "two" }]]);
  expect(slot.getByText("two updated")).toBeTruthy();

  list.mockClear();
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(list).not.toHaveBeenCalled();
  await slot.behavior.setRealtimeConnectionState("connected");
  expect(list.mock.calls).toEqual([[{ threadId: "one" }], [{ threadId: "two" }]]);
});

it("coalesces changes during an in-flight request into one follow-up", async () => {
  let resolve!: (value: { runs: Run[] }) => void;
  const list = vi.fn<() => { runs: Run[] } | Promise<{ runs: Run[] }>>()
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockImplementation(() => ({ runs: [makeRun({ title: "Latest" })] }));
  const slot = renderSlot({ component: Runs }, { threadId: "one" }, { rpc: { list } });
  cleanups.push(slot.lifecycle.unmount);
  await slot.behavior.emitRealtime("changed", { threadId: "one" });
  await slot.behavior.emitRealtime("changed", { threadId: "one" });
  expect(list).toHaveBeenCalledTimes(1);
  await act(async () => resolve({ runs: [makeRun({ title: "Stale" })] }));
  expect(await slot.findByText("Latest")).toBeTruthy();
  expect(list).toHaveBeenCalledTimes(2);
});
