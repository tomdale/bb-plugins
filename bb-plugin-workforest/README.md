# Workforest for BB

Workforest checkouts and BB agents, connected without duplicating worktrees.

## Workspace coordination

Open **+ → Use Workforest source…** and choose a template or repository. Each
source has one BB project rooted at its normal Workforest group directory, such
as `Code/Workspaces/<template>` or `Code/Repos/<repository>`. Selecting a source
creates no checkout or thread. The picker shows loading, registration, and
selection progress; source catalogs are cached for 30 seconds on the machine.

The compact Workforest environment control lists existing instances for the
selected source or creates an instance named from the new thread's title. Choose
an instance explicitly; source selection does not silently pick a workspace.
Template workspace threads receive coordinator context and delegate
implementation to repository-scoped children. Repository environments and delegated children
retain native Git and PR integration. Group directories are identity anchors,
not thread working directories. Existing checkout-specific projects remain
available; they are not renamed or deleted.

Coordinators receive `workforest_workspace_context` and
`workforest_delegate_to_repo`; workers receive the context tool. Delegation
requires a repository, task name, task brief, and done criteria. It defaults to
a Workforest task worktree branched from the member's clean, committed HEAD. Set
`setup: true` to run Workforest setup. Distinct task names isolate concurrent
work; repeating an identical recorded assignment returns its child rather than
spawning another. `checkout: "shared"` attaches the member checkout only when no
live BB thread is attached to it. Children inherit the coordinator's resolved
execution settings, with accept-edits as the permission fallback.

Workers report results and blockers to the parent using `bb thread tell`.
Coordinators inspect child output and coordinate explicit branch integration
before cross-repository verification. Nested task worktrees are not deleted
automatically when a child thread archives; remove them with `wf task delete`.
Role instructions guide behavior, not filesystem permissions. Checkout conflict
checks cover current BB threads; external tools can still access the same files.

Workspace selection records directory identity locally so coordinator tools can
be selected synchronously before runtime startup. Environment-provider creation
also seeds coordinator metadata. Plugin tools and instructions take effect when
a provider session is constructed; an already-running session needs a restart
before acquiring the role.

## UI

- **Composer project shortcut:** in a new-thread composer, open **+** and choose
  **Use Workforest source…** to search configured templates and cached
  repositories on a connected machine. Selecting a source creates or reuses its
  group-root BB project and selects the Workforest environment provider. Choose
  or create an instance in the environment control. The draft is preserved;
  source selection creates no checkout or thread.
- **Workforest sidebar page:** compact repository/workspace groups with
  five-change previews, expand/collapse, search across member repositories and
  paths, type and needs-attention filters, and recency/name sorting. The
  overview uses the full width; selecting a checkout opens its detail column
  with branch divergence, dirty file counts, integration and setup status.
  Update times reflect Workforest metadata, not Git commits or agent activity.
- **Create checkout:** one or more `owner/repository` names, or a Workforest
  template (including variants). The new thread's title supplies the checkout
  name; Workforest uses the machine's configured branch naming and setup hooks.
- **Task lanes:** create an isolated lane from a clean parent's committed HEAD,
  optionally running setup.
- **BB threads:** start a thread in a workspace root, repository, or task lane.
  Select an existing project on that machine or create/reuse a project for the
  exact checkout. Uses the project's default execution settings.
- **Thread header and panel:** recognize Workforest ownership by machine and
  path, with direct access to repository and task state. The homepage also links
  into Workforest.
- **Setup operations:** inspect recorded logs and retry failed setup.
  Long-running operations stay on the host with a worker lease, with bounded
  recent results in the UI.
- **Cleanup:** inspect queued post-archive checkouts, blocked checkouts with
  blocker reasons, reclaimable orphans, and recent cleanup history in the
  Workforest panel. Run dry-run previews or confirmed non-forced cleanups
  directly from the panel, or use background schedules and the CLI (see
  **Cleanup** below). The checkout detail panel also runs Workforest's
  standalone dry-run safety check.

## Requirements

- BB 0.44+ with Plugin SDK 0.6.5+.
- Workforest on the PATH of each selected BB machine, supporting
  `wf list/status/template list/delete --json` and `wf task new`.
- An enrolled, connected BB machine. The plugin never runs a remote machine's
  command on the BB server instead.

## Install locally

```sh
npm install --include=dev
bb plugin build
bb plugin install . --yes
```

Open **Workforest** in BB's sidebar. To develop against a running BB, use
`bb plugin dev`. Path installs refer to this checkout; retain it while
installed.

```sh
npm run typecheck
npm test
npm run build
bb plugin types --check
```

## Cleanup

The plugin tracks PR review worktrees and top-level Workforest worktrees and
workspaces visited by BB threads across directory switches. When a thread
archives or deletes, the plugin queues those checkouts for removal after a
grace period (`archiveGraceMinutes`, default 15 minutes). Unarchiving the
thread or opening another thread in the same checkout cancels the queued entry.

Deletion uses different modes for disposable review checkouts and authored work:

- **Top-level worktrees and workspaces:** the host runs non-forced
  `wf delete <selector> --json` after verifying repository and nested-task
  cleanliness with `git status --porcelain` and checking Workforest's dry-run
  preview. The plugin leaves blocked checkouts (dirty working trees, unmerged
  branches, or unmerged nested tasks) on disk and retries them after 1 hour,
  then every 6 hours, until `retryUnmergedDays` (default 14 days) elapses.
- **PR review worktrees** (`<reviews>/<repo>/pr-<number>`): the host runs
  `wf delete --force --json` inside the review directory because review
  checkouts hold no authored work and can accumulate stale checkout files.
  The plugin excludes persistent `<reviews>/<repo>/<repo>` base review
  workspaces.
- **Nested task lanes** (`_tasks/<change>/<slug>`): the plugin never deletes
  nested task lanes automatically.

Before every delete, the plugin verifies that no unarchived BB thread (primary
environment, plus linked work environments when exposed by the BB server), open
BB terminal (host-path or environment-scoped), sibling `_tasks/<change>` lane,
or BB project pinned at or inside the checkout references the path, resolving
symlinks on the host. The plugin never removes canonical default-branch
checkouts (`main`, `master`, or a worktree whose change name or checked-out
branch matches its repository's default branch) or stale entries.

Configure cleanup in BB **Settings → Plugins → Workforest**:

- `autoCleanupReviewsOnArchive` (default `true`) and
  `autoCleanupWorkspacesOnArchive` (default `true`) toggle post-archive queues.
- `archiveGraceMinutes` (default `15`) and `retryUnmergedDays` (default `14`)
  control the archive delay and blocked-checkout retry window.
- `reviewOrphanSweepMode` and `workspaceOrphanSweepMode` (`off`, `preview`, or
  `auto`; default `preview`) control the daily sweep (`03:17`) for unreferenced
  checkouts older than `reviewOrphanMinAgeDays` / `workspaceOrphanMinAgeDays`
  (default `7` days).

## CLI

Resolve machine IDs with `bb machine list`.

```sh
bb workforest list <host-id>
bb workforest status <host-id> <group/name>
bb workforest cleanup status <host-id>
bb workforest cleanup run <host-id> [--dry-run] [--include-orphans] [--all-unused] [--kind review|worktree|workspace|all] [--selector <selector>]
```

Omitting `--kind` (without `--selector`) scopes `bb workforest cleanup run` to
PR review worktrees. Pass `--kind worktree`, `--kind workspace`, `--kind all`,
or `--selector <group/name>` to include top-level checkouts.

## Ownership and safety

Workforest manages Git worktrees, workspace metadata, setup, branch policy, and
integration checks. BB sees existing checkouts as attached environments and
newly-created checkouts as provider-owned environments. BB manages thread
creation while cleanup runs through `wf delete` on the host machine.

All CLI execution uses argv arrays with `shell: false`; selectors, names, source
forms, and operation kinds are validated. Task directories come from fresh
Workforest metadata, not browser-supplied paths. Commands have time/output
limits and process-group cancellation on plugin disposal. Normal read calls
expire after 24 seconds; mutations run for up to 15 minutes. Workforest's
independent background initializers may continue after its initiating CLI exits.
Refresh status before retrying an interrupted operation.

Polling runs only while UI consumers are mounted (inventory/detail 10s,
operations 3s, thread links 30s); effects discard late results and reconnects
refresh data. Recent operation history lives in memory and can disappear after
host-worker eviction or reload. The plugin stores cleanup queues, tracked
paths, and recent cleanup history in SQLite. The UI shows failed host
operations explicitly, without converting failure into an empty successful
inventory.

The UI cleanup preview button checks Workforest safety alone and does not check
BB thread activity. Stop active external tools before invoking `wf delete`
manually.

## Current limits

- No nested task lane auto-cleanup, thread migration, PR review creation,
  template editing, or cache repair UI.
- Thread launch uses project defaults; change provider/model/permissions in BB's
  project/thread controls. The host's native new-thread composer cannot preserve
  an explicit unmanaged checkout path, so this plugin uses an explicit-path
  launch form instead.
- Linked threads are checked among the first 100 visible sidebar threads on the
  selected machine; archived/hidden threads are not enumerated. Branch names
  alone never establish a link.
- Logs show the last 24,000 characters and may contain sensitive output from
  user-authored setup scripts. They are never uploaded by this plugin.
- No remote-machine install or permission escalation. Install `wf` on each
  machine yourself.
