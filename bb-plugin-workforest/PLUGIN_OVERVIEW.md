# Workforest

Manage isolated development checkouts alongside the agents working in them.

Workforest adds a native BB sidebar destination for searchable worktrees and
multi-repository workspaces, with branch health, setup status, template
creation, and task lanes. A thread-header shortcut and side panel keep the
current checkout's context close to the conversation.

Expose Workforest templates, repositories, and existing checkouts through BB's
native environment picker without creating duplicate BB worktrees.

Commands run on the explicitly selected BB machine through host RPC, where the
host validates and bounds every mutation. Post-archive cleanup removes unused
PR review worktrees and runs non-forced `wf delete` on safe, unreferenced
worktrees and workspaces after a configurable grace period.

Requires Workforest installed on the selected machine and BB 0.42+ / Plugin SDK
0.4.47+.
