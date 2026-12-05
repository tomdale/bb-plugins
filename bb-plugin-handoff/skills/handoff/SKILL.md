---
name: handoff
description: >-
  Hand work off between BB threads: from a predecessor thread, spawn a
  background successor in its own Workforest worktree or in this thread's
  environment while leaving the currently selected thread active, and keep or
  archive this thread; from a successor thread (such as `Continue from
  @thread:<id>`), inspect the predecessor, move needed thread-storage files,
  and keep or archive the predecessor thread. Use when a message contains
  `$handoff` or `/handoff`, when asked to hand off, to move work into a new
  thread, to take over from another thread, to clear this thread while the work
  continues elsewhere, or to delegate a side task.
---

# Hand off work between threads

Text after `/handoff` or `$handoff` is the handoff instruction. `bb` reads this
thread, project, environment, and storage directory from `BB_THREAD_ID`,
`BB_PROJECT_ID`, `BB_ENVIRONMENT_ID`, and `BB_THREAD_STORAGE`.

First determine which thread is running:

- **Predecessor thread** (this thread holds the work being handed off): follow
  sections 1 through 3 to spawn a successor and finish this thread's part.
- **Successor thread** (the prompt directs this thread to take over or continue
  from an existing thread, such as `Continue from @thread:<id>` paired with
  `/handoff` or `$handoff`): `@thread:<id>` is the predecessor and this thread
  is the successor. Follow section 4; do not spawn another thread and do not
  run `bb thread archive --self`, because this thread is the successor.

When a message references `@thread:<id>` and the role is unclear (taking over
from `@thread:<id>` versus spawning a third thread), ask the user before
spawning or archiving anything.

## 1. Scope and classify the handoff

The instruction names work. List its work items and give each an owner: the
successor, or this thread.

The phrase that hands work off — "hand off this task", "`$handoff <task>`" —
owns the item it introduces: everything after the phrase, up to the next
instruction or the end of the message, whether that is one sentence, a list, or
a block of settings. "This task" and "the task below" name that introduced
item, not the rest of the message.

Sequencing words around the phrase name the items that stay: "before beginning",
"first … then", "while I …", "after that". Work the message asks for anywhere
else stays here.

Ask the user which items move when the phrase introduces no item, or when the
message draws no clear boundary between the item it introduces and work that
stays. State the split in one line before spawning: `<item> → successor; <item>
→ this thread`.

Continuation: the successor carries on the work in progress here. It attaches
to this environment with `--environment "$BB_ENVIRONMENT_ID"`, so uncommitted
edits, the branch, and background state stay exactly where they are.

Independent: the successor owns a separate task. It gets a fresh Workforest
worktree and leaves this checkout alone.

Ask which one the user means when the instruction could be either.

Ownership follows the moving item. A takeover moves the work this thread was
chartered to do; a delegation moves tangential work while this thread keeps its
primary task. Ask the user when the split does not settle it.

## 2. Spawn the successor

Spawn a visible top-level thread in the background: omit `--visibility`,
`--parent-self`, `--parent-thread`, and `--lifecycle-owner-thread`. The
successor outlives this thread's archive and reports to the user.

Match this thread's model by default so the successor runs as this one is
running (when a fast or lightweight triage thread hands off merge, publish, or
deep review authority, choose a stronger reasoning model from
`bb provider models` or ask the user):

```sh
bb thread show --self --json | jq -r .thread.providerId
bb thread log --self --json --all | jq -r '[.. | objects | select(has("execution")) | .execution] | last | [.model, .reasoningLevel] | @tsv'
```

Leave `--permission-mode` out; BB resolves one the provider accepts (Pi runs
only in `full`).

An independent handoff creates its workspace first, for the repository in
`git remote get-url origin` (`git@github.com:tomdale/bb-plugins.git` is
`tomdale/bb-plugins`). Worktree initialization continues in the background, so
the next command can run as soon as `wf new` returns:

```sh
wf new <slug> <owner/repo> --branch tomdale/<slug>
path=$(wf status <repo-name>/<slug> --json | jq -r .data.path)
```

Workforest owns that worktree and its branch. It starts at the repository's
committed HEAD, so commit or push anything the successor must read there.
`<repo-name>` is the repository without its owner (`tomdale/bb-plugins` is
`bb-plugins`). Its `wf delete <repo-name>/<slug>` later removes the worktree and
keeps the branch and cached mirror; it refuses a dirty or unmerged worktree.

Write the prompt to a file and pass `--prompt-file`, which keeps backticks and
`$` literal:

```sh
# continuation: this thread's environment
env=$BB_ENVIRONMENT_ID
# independent: the Workforest worktree from `wf new`
env=$(wf status <repo-name>/<slug> --json | jq -r .data.path)

bb thread spawn --project "$BB_PROJECT_ID" --environment "$env" \
  --title "<title>" --provider <id> --model <id> --reasoning-level <level> \
  --prompt-file handoff-prompt.md --json
```

The successor starts with no conversation history, so the prompt carries:

- `@thread:<this thread ID>`, with one line on what its transcript holds
- the user's handoff instruction verbatim, keeping the phrase that marks the
  moving item
- the task: goal, done criteria, what is finished, what remains, decisions
  already made with their reasons, dismissed or out-of-scope items, and
  explicit user corrections (voice, style, and scope rules) so the successor
  does not re-litigate settled points or repeat corrected phrasing
- inherited versus in-scope findings when continuing a review or multi-PR
  session
- the items that stay here, so the successor leaves them alone
- the state to build on: workspace path, branch, commits, PR, files it will
  edit, the verification run and its result
- ownership: a takeover successor owns the work this thread was chartered to do
  and its publish; a delegated successor owns its own item and reports to the
  user
- the paths and resources it must leave alone

Confirm the successor started: `bb thread show <id>` reports `starting` or
`active` with the prompt delivered. Leave the user's currently selected thread
active by linking the successor as `@thread:<id>` in your reply; run
`bb thread open <id>` only if the user asks to switch to it, because
`bb thread open` switches the focused pane in BB. If the spawn fails, report
the failure and keep the work here.

## 3. Finish this thread's part

Delegation, a tangential task that frees this thread to focus on its primary
task: leave this thread open. Tell the user the primary task stays here and
propose resuming it with the next concrete step. If several next steps are
reasonable, ask which one to take, then begin the chosen step.

Takeover, where the successor owns the work this thread was chartered to do:
list the major tasks this thread still owns — the split's items that stay here
and any planned work the instruction never named. If none remain, make this
thread's share durable, then archive it. If any remain or their ownership is
unclear, leave this thread open and ask the user whether the successor should
take them or this thread should resume them. Archive only when all major work
has an owner and this thread has none.

For a takeover with no remaining major work, finish these steps before
archiving:

1. Commit completed work on the current branch. A bb-managed worktree deletes
   its directory, uncommitted files, and untracked files five minutes after its
   last thread is archived, and keeps only the branch.
2. Push it and merge or open the PR under the repository's rules, including a
   repository skill that owns publish and cleanup. A successor in its own
   worktree starts from origin, not from this disk.
3. Remove only what nothing else uses: merged local branches, finished task
   worktrees, temporary files, environments whose threads are gone. Never
   delete this thread's own workspace directory while this thread still needs
   to run turns there; BB rejects turns when the thread directory is missing. A
   finished Workforest worktree closes with `wf delete <repo-name>/<slug>`,
   which keeps the branch and cached mirror and refuses dirty or unmerged work.
4. Run `bb thread archive --self`. Complete any confirmation BB presents; if
   the user cancels, keep this thread open.

Never delete or move what the successor relies on. A continuation successor
shares this workspace, so its files, branch, untracked files, and environment
stay. A separate successor still reads files this thread created, such as
transcripts, plans, drafts, and generated artifacts, so carry what it needs
into the prompt or a tracked file before removing the original. Secrets stay
out of both, since a prompt is read by later readers and a tracked file is
committed.

Ask the user before deleting a worktree or branch that holds unmerged commits,
which would lose work that exists nowhere else.

## 4. Run from the successor thread

Use this flow when the prompt starts this thread to take over or continue from
`@thread:<predecessor-id>` (for example via BB's "Handoff to new thread", which
opens with `Continue from @thread:<id>`). This thread is the successor and
`@thread:<predecessor-id>` is the predecessor.

### Inspect the predecessor

Read the predecessor's metadata, transcript, and thread storage before making
changes:

```sh
bb thread show <predecessor-id> --json
bb thread log <predecessor-id> --all
[ -n "$BB_THREAD_STORAGE" ] && [ -d "$(dirname "$BB_THREAD_STORAGE")/<predecessor-id>" ] && \
  ls -la "$(dirname "$BB_THREAD_STORAGE")/<predecessor-id>"
```

Check these fields from `bb thread show <predecessor-id> --json`:

- `thread.status`, `thread.archivedAt`, `thread.activeBackgroundAgentCount`,
  and `thread.queuedMessageCount`
- `environment.id`, `environment.path`, `environment.branchName`, and
  `environment.managed`

### Scope and classify

Apply section 1's split rules with roles reversed: list the work items from the
instruction and the predecessor's transcript, and assign each item to this
thread or to `@thread:<predecessor-id>`.

- **Takeover:** this thread assumes the primary task from
  `@thread:<predecessor-id>`.
- **Delegation:** this thread handles a tangential task while
  `@thread:<predecessor-id>` keeps its primary task.

When work divides between the two threads, write the split in one line:
`<item> → this thread; <item> → @thread:<predecessor-id>`. Ask the user before
moving files or archiving when the split or takeover-versus-delegation
classification is unclear.

### Transfer files and check workspaces

Compare `BB_ENVIRONMENT_ID` with the predecessor's `environment.id`, and check
the predecessor's thread storage at
`$(dirname "$BB_THREAD_STORAGE")/<predecessor-id>` when `BB_THREAD_STORAGE` is
set:

- **Predecessor thread storage:** when archiving the predecessor, move any
  working files, scripts, or build outputs this thread needs from
  `$(dirname "$BB_THREAD_STORAGE")/<predecessor-id>` into `$BB_THREAD_STORAGE`,
  and update any hardcoded paths inside them that reference `<predecessor-id>`.
  When leaving the predecessor open, copy what this thread needs into
  `$BB_THREAD_STORAGE` and leave the predecessor's files untouched.
- **Shared environment** (`environment.id` equals `BB_ENVIRONMENT_ID`): leave
  the workspace, branch, uncommitted edits, and untracked files in place.
- **Separate environment** (`environment.id` differs from `BB_ENVIRONMENT_ID`):
  inspect the predecessor's workspace with `bb git status <predecessor-env-id>`
  (or `git -C <path> status`). Bring over or commit and push any uncommitted
  edits or unpushed commits this thread needs. Before archiving the
  predecessor, make completed work in that workspace durable (commit completed
  work, push or open a PR under the repository's rules, and remove only unused
  branches, worktrees, or temporary files). Ask the user before deleting a
  worktree or branch that holds unmerged commits. When you archive the last
  thread on a bb-managed worktree, BB deletes the worktree directory,
  uncommitted files, and untracked files five minutes later.

### Dispose of the predecessor and continue here

- **Delegation:** leave `@thread:<predecessor-id>` open and begin this thread's
  assigned task.
- **Takeover:** check whether `@thread:<predecessor-id>` holds any major tasks
  outside this thread's scope (items assigned to it by the split, or planned
  work from its transcript that the instruction omitted) or has live activity
  (`thread.status` is `starting`, `active`, or `stopping`;
  `activeBackgroundAgentCount > 0`; or `queuedMessageCount > 0`).
  - If major work belongs to the predecessor, ownership of a major task is
    unclear, or the predecessor has live activity, leave
    `@thread:<predecessor-id>` open and ask the user whether this thread should
    take that work or wait for active work to finish before archiving it.
  - If no major work belongs to the predecessor and it has no live activity,
    complete the thread-storage transfer and any separate-workspace durability
    steps above, then archive the predecessor (skip if `thread.archivedAt` is
    already set):

    ```sh
    bb thread archive <predecessor-id>
    ```

    Complete any confirmation BB presents; if the user cancels, leave
    `@thread:<predecessor-id>` open.

Report what moved from `@thread:<predecessor-id>` and whether it was archived
or left open, then proceed with this thread's work.
