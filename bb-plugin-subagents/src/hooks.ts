import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { BatchSummary, rpcContract, Run } from "./contracts.ts";

type RunsSnapshot = { runs: Run[]; batches: BatchSummary[]; error: string | null };
type ListRuns = () => Promise<{ runs: Run[]; batches?: BatchSummary[] }>;
const emptySnapshot: RunsSnapshot = { runs: [], batches: [], error: null };
const runsByThread = new Map<string, ThreadRuns>();

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

class ThreadRuns {
  snapshot = emptySnapshot;
  connection?: ReturnType<typeof useRealtimeConnectionState>;
  readonly listeners = new Set<() => void>();
  private scheduled = false;
  private fetching = false;
  private invalidated = false;

  refresh(list: ListRuns) {
    if (this.fetching) {
      this.invalidated = true;
      return;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(async () => {
      this.scheduled = false;
      if (this.listeners.size === 0) return;
      this.fetching = true;
      try {
        const listed = await list();
        this.snapshot = { runs: listed.runs, batches: listed.batches ?? [], error: null };
      } catch (cause) {
        this.snapshot = { ...this.snapshot, error: errorMessage(cause) };
      } finally {
        this.fetching = false;
      }
      for (const listener of this.listeners) listener();
      // Changes during an RPC may not be in its result. Coalesce them into one follow-up.
      if (this.invalidated) {
        this.invalidated = false;
        this.refresh(list);
      }
    });
  }
}

export function useRuns(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const subscribe = useCallback((listener: () => void) => {
    const entry = runsByThread.get(threadId) ?? new ThreadRuns();
    runsByThread.set(threadId, entry);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      queueMicrotask(() => {
        if (entry.listeners.size === 0 && runsByThread.get(threadId) === entry) runsByThread.delete(threadId);
      });
    };
  }, [threadId]);
  const getSnapshot = useCallback(() => runsByThread.get(threadId)?.snapshot ?? emptySnapshot, [threadId]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);

  const [actionError, setActionError] = useState<string | null>(null);
  const report = useCallback((cause: unknown) => setActionError(errorMessage(cause)), []);
  const list = useCallback(() => rpc.call("list", { threadId }), [rpc, threadId]);
  const refresh = useCallback(() => {
    setActionError(null);
    runsByThread.get(threadId)?.refresh(list);
  }, [threadId, list]);

  useRealtime("changed", payload => {
    const changedThreadId = (payload as { threadId?: string } | null | undefined)?.threadId;
    if (changedThreadId == null || changedThreadId === threadId) refresh();
  });
  const connection = useRealtimeConnectionState();
  useEffect(() => {
    const entry = runsByThread.get(threadId);
    if (!entry) return;
    const previous = entry.connection;
    entry.connection = connection;
    if (previous === undefined || (previous !== "connected" && connection === "connected")) {
      refresh();
    }
  }, [connection, threadId, refresh]);

  return {
    runs: snapshot.runs,
    batches: snapshot.batches,
    error: actionError ?? snapshot.error,
    report,
    rpc,
    refresh,
  };
}
