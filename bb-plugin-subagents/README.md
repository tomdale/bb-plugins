# Subagents for BB

A native BB plugin inspired by [pi-subagent-in-memory](https://github.com/ross-jill-ws/pi-subagent-in-memory). Agents start independent background workers; users inspect live status summaries, execution specs, and read-only transcripts, or detach a subagent into a child thread of its parent thread.

## Agent tools

- `subagent_create({ task, title?, model?, reasoningLevel?, timeout? })` returns a run ID immediately. It inherits the calling thread's provider, model, reasoning level, service tier and permissions; `model` selects another model of that provider and `reasoningLevel` selects another level that model supports. A worker on another model keeps the inherited level when that model supports it and otherwise starts at the model's default. When the original thread is already at its active worker limit, the run queues (`status: "queued"`, `threadId: null`) and starts automatically as slots free up, deeper runs first and then oldest first. Completion delivers bounded output to the caller.
- `subagent_status({ id? })` reads status and up to 32,000 characters of output, or lists up to 100 owned runs.
- `subagent_kill({ id?, reason? })` stops a background worker and preserves partial output. Killing a queued run removes it from the queue; killing a queued resume cancels the resume and restores the run's earlier settled state. Without an ID it lists owned runs. Agents cannot kill detached sessions, themselves, peers, or ancestors.
- `subagent_resume({ id, message?, timeout? })` continues a settled worker (completed, failed, timed out, or killed) in its existing session with a fresh time budget, or re-queues a run stopped before it started. `message` steers it with new instructions; without one it continues where it left off, except that a completed worker needs a message. At capacity, the resume queues like `subagent_create`. The caller gets a completion report again. The tool refuses runs that are still working or already queued, detached sessions, and runs owned by another thread.

Tools advertise their behavior through schemas; parent threads receive no injected instructions. Hidden worker threads receive a two-sentence reminder to put their full report in their final message without trailing tool calls.

## Subagents pane and detachment

Open **Subagents** from the thread context card, the active banner above the composer, or the side panel's Actions list. The full panel groups runs into **Active** and **Inactive** trees. Each run shows its title, age, a one-sentence status summary, provider, model, and thinking level. Queued runs show their position in the queue. During bursts, the plugin calls the summarizer at most once every 10 seconds, with a 30-second backstop when output changes.

Selecting a subagent opens its detail view with clickable parent and child links, status summary, execution specs, error or output-warning alerts, and live composer-free transcript.

**Detach subagent** converts the worker into a visible child thread of its parent thread (`parentThreadId: ownerThreadId`), disables its background subagent timeout, notifies the calling agent, and navigates to the child thread.

The thread context card shows working, queued, and settled runs. On phones and in narrow panes, a banner above the composer shows the active counts and expands to list working and queued runs. Select a run on either surface to open its detail view. A Bot glyph marks the root thread in the sidebar while runs are working or queued.

The pane shows up to 100 runs, including nested workers in the original thread. Original-thread interruption leaves workers running under their own timeout. When a run settles, the plugin extracts the report from the worker's recent turns in the current dispatch (recovering an earlier substantive message if a trailing tool call left a stub or garbled final reply, asking once for a restatement on an empty or garbled turn with no report, and truncating reports over 32,000 characters by preserving the head and tail with an omission marker), cancels any still-queued children created by that worker, and then stops and archives its thread. When a worker ends a turn after `update_environment_directory` or with a non-plugin queued follow-up, settlement waits up to 60 seconds for BB's continuation turn to start. A timed-out or killed worker keeps its session, so it can be resumed. Pending completion/detachment notifications are persisted and retried after reload; delivery is at-least-once across crashes.

## Execution and limits

Workers are **hidden BB threads**, not in-process Pi sessions. They consume normal BB concurrency slots and provider runtimes. They reuse the original environment, create no additional worktrees, and share files; coordinate concurrent edits. Hidden visibility and the read-only panel are UI organization, not access-control boundaries.

Settings: maximum nesting depth (default 2, range 1–10), maximum working background runs per original thread (default 4, range 1–32; up to 64 additional runs may wait in the queue per original thread), default timeout in seconds (1800, 0 for unlimited, maximum 86400), and local status summaries only (default off). When local-only summaries are off and a Vercel AI Gateway key is configured in `~/.pi/agent/auth.json` or `AI_GATEWAY_API_KEY`, the plugin sends each run's title, status, and up to 2,000 characters of its latest or recovered output excerpt to Vercel AI Gateway (`google/gemini-2.5-flash-lite`) to write the one-sentence panel status; enable **Local status summaries only** to keep summaries local without external requests. A run's timeout clock starts when BB begins its turn, and does not count time spent queued in the plugin or waiting on BB's host concurrency limit. The reconcile loop checks timeouts every five seconds. Existing runs keep their deadline; raising the active limit drains queued runs immediately. To break nested-delegation deadlocks when every working slot in a root thread holds a parent with queued children, the plugin admits one queued child at a time above the active cap (preserving escape capacity even if the limit is lowered below already-working parents, up to 32); if BB's host-wide concurrency limit is filled with waiting parents across separate root threads, users can stop them manually.

### Timeouts

A timeout marks when a worker must start wrapping up; the plugin stops it only after a grace period. The grace period is 10% of the timeout, between 30 and 600 seconds.

1. Before the deadline, a worker whose timeout is long enough gets time-check messages: at 8, 4, and 2 grace periods before the deadline, each only when it falls in the second half of the budget. A 60-second run gets none, a 30-minute run gets two, and a 24-hour run gets three. Each message says the worker must keep working and asks for more than the last: highest-value work first, then favor finishing what is in progress, then take on only what fits in the time left. A worker that took a time check as an order to stop would end its turn and settle as completed, so the messages say they are not a stop request.
2. At the deadline the worker is steered to stop starting new work, leave files consistent, and begin its reply with COMPLETE or INCOMPLETE, followed by what is done and what remains. The run shows as **Wrapping up**.
3. If the worker goes idle in the grace period, its first line decides the outcome: COMPLETE settles the run as `completed`; INCOMPLETE, or no clear verdict, settles it as `timed-out` with the report as its output. If the worker does not go idle, the plugin stops it when the grace period ends and the run is `timed-out`. A worker that goes idle on its own at the deadline counts as completed.

The owner's notification for a failed, timed-out, or killed run names `subagent_resume`. Resuming unarchives the worker thread, sends the continue message (plus any steering), and starts a new timeout schedule. The pane shows how many times a run was resumed.

The core lifecycle owner is the original thread; its archive/delete lifecycle can stop workers, unlike ordinary interruption.

## Development and installation

From this package: `npm ci`, `npm run typecheck`, `npm test`, `npm run build`. Run `scripts/bb-plugin-smoke <plugin-path>` from the repository root for isolated activation. Install a built canonical copy with `bb plugin install <canonical>/bb-plugin-subagents --yes`.

Inspired by the MIT-licensed reference package; this implementation uses BB's public Plugin SDK and native provider sessions.
