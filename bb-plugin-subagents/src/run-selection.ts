import { useSyncExternalStore } from "react";
import { experimental_useAppPanel } from "@get-bb/plugin-sdk/app";

type RunSelection = { threadId: string; runId: string | null };
const pendingByThread = new Map<string, RunSelection>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  for (const listener of listeners) listener();
}

export function useOpenSubagents(threadId: string) {
  const panel = experimental_useAppPanel();
  return (runId: string | null) => {
    if (!panel.openTab({ tab: { id: "subagents", context: { kind: "thread" }, availability: "action" } })) return;
    pendingByThread.set(threadId, { threadId, runId });
    notify();
  };
}

export function usePendingRunSelection(threadId: string) {
  return useSyncExternalStore(subscribe, () => pendingByThread.get(threadId) ?? null);
}

export function consumeRunSelection(selection: RunSelection) {
  if (pendingByThread.get(selection.threadId) !== selection) return;
  pendingByThread.delete(selection.threadId);
  notify();
}
