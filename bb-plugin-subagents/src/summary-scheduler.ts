import type { Run } from "./contracts.ts";
import { OUTPUT_LIMIT } from "./output.ts";
import { fallbackSummary, SUMMARY_EXCERPT_LIMIT } from "./summarizer.ts";

export interface SummarySchedulerDeps {
  minIntervalMs: number;
  now(): number;
  /** Current working agent run, or undefined once it settled/detached (sync PK read). */
  current(runId: string): Run | undefined;
  /** Full, unclipped output of the worker thread. */
  readOutput(threadId: string): Promise<string>;
  summarize(run: Run, excerpt: string): Promise<string>;
  /** Applies the summary if the run is still in the state `basis` describes; returns false when stale. */
  commit(
    runId: string,
    basis: Run,
    fullOutput: string,
    summary: string,
    fingerprint: string,
  ): Promise<boolean>;
  warn(message: string): void;
}

interface Entry {
  threadId: string;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  dirty: boolean;
  lastStartedAt: number;
  fingerprint?: string;
  unchangedAt: number;
}

export function outputFingerprint(full: string): string {
  return `${full.length}:${full.slice(-SUMMARY_EXCERPT_LIMIT)}`;
}

/**
 * Throttles live status summaries per working subagent and keeps output reads
 * and LLM calls off the per-run mutation lock. The first change summarizes on
 * the next tick; bursts collapse into at most one job per `minIntervalMs` with
 * a trailing pass when activity arrived mid-flight.
 */
export class SummaryScheduler {
  private entries = new Map<string, Entry>();
  private disposed = false;

  constructor(private deps: SummarySchedulerDeps) {}

  request(runId: string, threadId: string, options?: { immediate?: boolean }): void {
    if (this.disposed) return;
    let entry = this.entries.get(runId);
    if (!entry) {
      entry = {
        threadId,
        dirty: false,
        lastStartedAt: Number.NEGATIVE_INFINITY,
        unchangedAt: 0,
      };
      this.entries.set(runId, entry);
    } else {
      entry.threadId = threadId;
    }

    if (entry.running) {
      entry.dirty = true;
      return;
    }

    const immediate = options?.immediate ?? false;
    if (entry.timer) {
      if (!immediate) return;
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }

    const wait = immediate
      ? 0
      : Math.max(0, entry.lastStartedAt + this.deps.minIntervalMs - this.deps.now());
    const timer = setTimeout(() => {
      if (entry.timer !== timer) return;
      entry.timer = undefined;
      if (this.disposed || this.entries.get(runId) !== entry) return;
      entry.running = this.runJob(runId, entry);
    }, wait);
    timer.unref?.();
    entry.timer = timer;
  }

  forget(runId: string): void {
    const entry = this.entries.get(runId);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.dirty = false;
    this.entries.delete(runId);
  }

  unchangedAt(runId: string): number {
    return this.entries.get(runId)?.unchangedAt ?? 0;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const inflight: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      entry.dirty = false;
      if (entry.running) inflight.push(entry.running);
    }
    this.entries.clear();
    await Promise.allSettled(inflight);
  }

  private async runJob(runId: string, entry: Entry): Promise<void> {
    entry.lastStartedAt = this.deps.now();
    entry.dirty = false;
    try {
      const basis = this.deps.current(runId);
      if (!basis) {
        this.forget(runId);
        return;
      }

      let full: string;
      try {
        full = await this.deps.readOutput(entry.threadId);
      } catch (cause) {
        this.deps.warn(String(cause));
        return;
      }

      if (this.disposed || this.entries.get(runId) !== entry) return;
      if (!full.trim()) {
        entry.unchangedAt = this.deps.now();
        return;
      }

      const fingerprint = outputFingerprint(full);
      const knownFingerprint = entry.fingerprint ?? basis.summaryFingerprint ?? undefined;
      let changed: boolean;
      if (knownFingerprint !== undefined) {
        changed = fingerprint !== knownFingerprint;
      } else if (full.length >= OUTPUT_LIMIT) {
        // After a reload without a persisted fingerprint, treat over-limit outputs as changed so tail updates are never missed.
        changed = true;
      } else {
        changed = full.slice(0, OUTPUT_LIMIT) !== basis.output;
      }

      if (!changed) {
        entry.fingerprint = fingerprint;
        entry.unchangedAt = this.deps.now();
        return;
      }

      const excerpt = full.slice(-SUMMARY_EXCERPT_LIMIT);
      let summary: string;
      try {
        summary = await this.deps.summarize({ ...basis, output: full }, excerpt);
      } catch (cause) {
        this.deps.warn(String(cause));
        summary = fallbackSummary({
          title: basis.title,
          task: basis.task,
          status: basis.status,
          error: basis.error,
          excerpt,
        });
      }

      if (this.disposed || this.entries.get(runId) !== entry) return;

      const committed = await this.deps.commit(runId, basis, full, summary, fingerprint);
      if (committed) {
        entry.fingerprint = fingerprint;
      } else {
        entry.fingerprint = undefined;
        entry.dirty = true;
      }
    } catch (cause) {
      this.deps.warn(String(cause));
    } finally {
      entry.running = undefined;
      if (entry.dirty && !this.disposed && this.entries.get(runId) === entry) {
        this.request(runId, entry.threadId);
      }
    }
  }
}
