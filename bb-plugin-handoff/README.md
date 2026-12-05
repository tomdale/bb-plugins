# BB Handoff

The `/handoff` slash command for every agent in every project. BB injects the
plugin's `handoff` skill into the provider, so the command works the same in
Codex, Claude Code, Pi, and any other provider.

`/handoff <instructions>` tells the agent to move work into a new BB thread and
says what happens to the thread it leaves behind:

- The instruction's work is split first: the handoff phrase owns the item it
  introduces, and work the message asks for elsewhere stays in the source
  thread. The agent states the split in one line before spawning, and asks first
  when the boundary is unclear.
- A **continuation** handoff starts the successor in the current environment, so
  uncommitted edits and the branch carry over untouched.
- Any **other** handoff creates a new Workforest worktree (`wf new <slug>
  <owner/repo> --branch tomdale/<slug>`) and attaches the successor there, so
  the two threads never share a checkout.
- A **delegation** hands a tangential task away: the source thread stays open,
  keeps its primary task, and proposes resuming it with the next concrete step.
- A **takeover** hands the current primary task away: the source thread archives
  only when no other major tasks remain planned for it, after committing,
  publishing, and cleaning up under the repository's rules. If major work
  remains or its ownership is unclear, the source thread stays open until the
  user resolves who owns it.

The agent spawns the successor in the background as a visible top-level thread
at the source thread's provider, model, and reasoning level, leaving the user's
currently selected thread active. Its prompt holds the instruction verbatim,
the state of the work, and `@thread:<source>` for its transcript. Files the
successor still reads stay in place.

`/handoff` (or `$handoff`) also works when run inside a successor thread that
continues from an existing thread, such as BB's "Handoff to new thread" prompt
(`Continue from @thread:<id>`). In that role, the thread inspects the
predecessor's state, transcript, and thread storage, moves needed files from the
predecessor's thread storage into `$BB_THREAD_STORAGE` (updating hardcoded
predecessor thread IDs), safeguards any separate workspace, and archives the
predecessor with `bb thread archive <predecessor-id>` when a takeover leaves no
major work or live activity there.

The server entry registers no routes, tools, or settings. The workflow runs
through the `bb` CLI (`bb thread spawn`, `bb thread show`, `bb thread log`,
`bb thread archive`) and `wf`.

## Verify

Run `npm ci`, `npm run typecheck`, and `npm run build` from this directory, then
the repository's `scripts/bb-plugin-smoke bb-plugin-handoff` to check activation
in a throwaway BB server. The daily app loads the plugin only from the canonical
`main/bb-plugin-handoff` path.

After installing, `bb skill list` lists `handoff`, and typing `/handoff` in a
thread composer inserts the skill.
