## Background help, visible when you need it

Give BB agents small tools to start background subagents or batches, check their progress, stop stuck work, and resume workers that ran out of time. Workers inherit the calling thread's provider, permissions, and environment by default, or target another enabled provider, an existing host folder, or a fresh BB worktree.

## Follow the work

The **Subagents** side panel groups active and inactive runs into trees and opens each run's live, read-only transcript. The thread context card lists recent runs, and a banner shows active counts on phones and in narrow panes. A Bot glyph marks the root thread in the sidebar while runs are working or queued. Completion sends a bounded result back to the calling agent and releases the worker runtime.

## Timeouts that wind down

Workers get time-check messages as the deadline nears and a wrap-up request at the deadline. The plugin stops a worker only after a grace period that scales with its timeout. The calling agent can resume a settled worker in its existing session, optionally with new instructions.

## Detach into a child thread

Select **Detach subagent** to convert a background worker into a normal interactive child thread of its parent thread without losing its session or history.

## Native BB execution

This plugin uses hidden BB threads that reuse the original environment by default, or start in a target folder or BB-managed worktree; workers consume normal agent runtime and concurrency resources. Excess runs above a thread's active cap queue automatically and start as slots open, with each run's timeout clock starting when its turn begins. Shared environments require coordinated edits.

Inspired by [pi-subagent-in-memory](https://github.com/ross-jill-ws/pi-subagent-in-memory).
