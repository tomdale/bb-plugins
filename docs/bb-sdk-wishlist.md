# BB Plugin SDK wishlist

Enhancements to BB's Plugin SDK that Tom's plugins would use, each with the
use case that needs it, what the plugin does without it, and a possible API.
This is private tracking: nothing here has been requested from the BB team.

Add an entry when an SDK limit shapes a design. Each entry states the observed
BB and SDK versions, so later entries can be rechecked against newer releases.
Set **Status** to _filed_ with a link once a request goes upstream.

## Extend or replace BB's built-in thread search

- **Status:** not filed
- **Tested on:** BB 0.52.0 / Workstreams pins SDK 0.6.216 (host SDK 0.6.324)
- **Use case:** Workstreams maintains summary embeddings for analyzed active
  and archived threads and wants BB's built-in thread search (`Cmd+K`, the
  sidebar **Search threads** item, and Quick Palette **Search threads…**) to
  blend semantic matches with keyword hits, show workstream and pull request
  context, and report spend-cap pauses without failing search
- **Limit:** `thread.search` opens `CommandPaletteDialog` directly in
  `ThreadSearchPaletteMode` (`app/dist/assets/CommandPaletteDialog-*.js`,
  `ThreadSearchPaletteMode-*.js`), which merges client-side fuzzy title matches
  with `GET /api/v1/threads/search` (SQLite FTS5 over `thread_search_segments`
  in `server/dist/start-server.js`). BB exposes no server or client
  search-provider hook for `/api/v1/threads/search` and no exclusive slot for
  the quick palette or thread search. `app.commands.register` adds flat palette
  items without drill-in search modes and drops default shortcuts that collide
  with `Cmd+K`, while `bb.ui.registerMentionProvider` feeds only composer
  `@`-mention search (`/api/v1/plugins/mentions/search`)
- **Workaround:** Workstreams mounts its own hybrid thread search dialog through
  `experimental_appOverlay`, places a **Search threads…** trigger at the top of
  `WorkstreamsThreadList`, and registers `Workstreams: search threads` on
  `Cmd+Alt+K` (`Ctrl+Alt+K`). Users who want `Cmd+K` to open hybrid search must
  rebind the shortcut in Settings → Keyboard
- **Possible API:** a thread-search provider hook (such as
  `experimental_registerThreadSearchProvider`) that receives `{ query, scope, signal }`,
  supports a provider-declared debounce (so remote embedding calls do not fire
  on BB's 150 ms keystroke timer), and returns ranked
  `{ threadId, score, excerpt, matchKind }` hits plus an optional degraded-mode
  notice; or an exclusive `experimental_threadSearch` palette-mode slot so a
  plugin rendering `experimental_threadList` can supply the `Cmd+K` search
  surface directly

## Detach a native tool call without a user form

- **Status:** not filed
- **Tested on:** BB 0.51.0 / Subagents builds against SDK 0.6.216 (host SDK 0.6.220)
- **Use case:** Subagents fans out a batch of background workers and delivers
  one combined report back to the caller without holding the parent turn or
  concurrency slot open
- **Limit:** Only `bb.ui.requestInput` detaches a native tool call from its
  request; non-form tool calls abort on plugin dispose and tie up the parent
  turn and concurrency slot
- **Workaround:** `subagent_batch` returns immediately with a durable batch ID,
  collects settled members in SQLite, and sends one combined report once all
  members settle
- **Possible API:** a durable `ctx.experimental_defer({ durableKey })` handle
  whose result a reloaded plugin can deliver to the calling thread without
  rendering a composer form

## Resolve and validate spawn execution options without creating a thread

- **Status:** not filed
- **Tested on:** BB 0.51.0 / Subagents builds against SDK 0.6.216 (host SDK 0.6.220)
- **Use case:** Subagents validates cross-provider model shorthands,
  never-raise permission modes, and service tiers before queueing a run
- **Limit:** BB exposes no dry-run resolver for `threads.spawn` execution
  options; plugins must duplicate BB's server-side default model, permission
  ranking, and service-tier compatibility rules
- **Workaround:** Subagents resolves providers, catalogs, permission modes, and
  service tiers in `src/execution.ts` before inserting a queued run
- **Possible API:** `threads.resolveExecutionOptions({ projectId, environmentId, providerId, model, reasoningLevel, permissionMode, serviceTier })`
  returning the canonical options, adjustments, or validation error

## Worktree base commits, environment retention across archive, and restore events

- **Status:** not filed
- **Tested on:** BB 0.51.0 / Subagents builds against SDK 0.6.216 (host SDK 0.6.220)
- **Use case:** Subagents wants to cut a clean-room worktree at an exact commit
  SHA, preserve it across archive for `subagent_resume`, and send the resume
  message once BB finishes restoring it
- **Limit:** `managed-worktree` accepts only a named or default branch (no base
  commit SHA or dirty-tree snapshot). When a plugin archives the last thread on
  a worktree, BB tears the worktree down after five minutes, and
  `threads.restoreEnvironment` returns before BB finishes restoring the
  workspace with no completion event
- **Workaround:** Subagents exposes `directory` for pre-built checkouts, stops
  settled worktree workers without archiving them until retention expires or
  the original thread archives, and polls restore completion in `reconcile()`
- **Possible API:** `baseCommit` on `managed-worktree`, `threads.archive({ keepEnvironment })`
  tied to the lifecycle owner, and an `environment.restored` event

## Exclude or replace native BB actions in thread menus

- **Status:** not filed
- **Tested on:** BB 0.51.0 / Workstreams pins SDK 0.6.216 (host SDK 0.6.220)
- **Use case:** Workstreams derives each thread's BB section from its workstream,
  registers **Move to workstream** (`workstreams/move-to-workstream`) through
  `app.slots.experimental_threadAction`, and delegates Sidebar, Overview, and
  phone Home row menus to `experimental_ThreadActionsContextMenu`. Moving a
  thread through BB's native **Move to section** conflicts with that rule, so
  Workstreams' reconciler records and reverts the change
- **Limit:** `PluginThreadActionsMenuBaseProps` (`experimental_ThreadActionsMenu`
  and `experimental_ThreadActionsContextMenu`) supports adding `inline` items
  but offers no way to omit built-in `bb--core/*` actions, and
  `PluginThreadActionRegistration` offers no `replaces` field. BB therefore
  renders **Move to section** right above **Move to workstream** in the thread
  header **⋯** menu and in every `experimental_ThreadActionsContextMenu` surface
- **Workaround:** Workstreams lists **Move to workstream** alongside BB's
  native **Move to section** in every thread menu and lets its reconciler
  revert direct section moves
- **Possible API:** an optional `replaces?: string` (such as
  `"bb--core/moveToSection"`) on `PluginThreadActionRegistration` when the
  registering plugin holds the active `experimental_threadList` slot (covering
  the thread header menu as well), and/or an `exclude?: readonly string[]` prop
  on `experimental_ThreadActionsMenu` and `experimental_ThreadActionsContextMenu`

## Prevent `experimental_ProviderModelPicker` from firing `onChange` without user input

- **Status:** not filed
- **Tested on:** BB 0.51.0 / Workstreams pins SDK 0.6.216 (host SDK 0.6.217)
- **Use case:** Workstreams settings rows mount `experimental_ProviderModelPicker`
  for six stored model preferences (including direct Vercel AI Gateway defaults
  that run without invoking Pi's scoped catalog) and persist every `onChange`
  callback immediately
- **Limit:** `PluginProviderModelPicker` (`apps/app/src/components/plugin/PluginProviderModelPicker.tsx`)
  runs a `useEffect` whenever `controller.modelCatalogIsVerified` becomes true
  and calls `onChange` with `resolveModelCatalogSelection`'s fallback value
  whenever `value.model` is missing from the provider's live catalog (or when
  reasoning level or service tier normalizes). Opening Settings on a machine
  whose Pi catalog omits a stored model replaces that stored preference with
  Pi's default model (such as `anthropic/claude-fable-5-2` or
  `vercel-ai-gateway/openai/gpt-6-luna`) without any click, and the trigger
  displays the substituted model instead of `value.model`
- **Workaround:** Workstreams' `ModelField` wraps the picker in capture-phase
  click and keydown handlers so `onChange` saves only after an explicit
  selection gesture (ignoring trigger clicks and search typing). When an
  unprompted `onChange` reports a different provider or model, `ModelField`
  renders the stored model ID beside a **Change** button with explicit **Save**
  and **Cancel** controls instead of the substituted trigger label. This
  relies on BB's popover trigger attributes (`aria-haspopup`, `aria-expanded`)
  and provider tab markup (`[role="group"][aria-label="Providers"]`)
- **Possible API:** fire `onChange` only from explicit user selections (model
  click, reasoning or tier change, provider switch), display `value.model`
  verbatim with an "unlisted" indicator when the catalog does not contain it,
  and optionally expose an `onValidation` or `onCatalogMismatch` callback for
  plugins that want to react to unavailable stored values

## Per-group concurrency limits

- **Status:** not filed
- **Tested on:** BB 0.49.0 / Subagents builds against SDK 0.6.99
- **Use case:** Subagents limits active workers per original thread while letting
  agents fan out 6–12 runs without hitting cap errors
- **Limit:** BB's built-in `concurrency-limit` plugin covers only global and
  per-host scopes. `bb.experimental_hooks.on("message.dispatch")` is
  experimental, runs under a single server-wide lock, and releases plugin holds
  while a plugin is reloading (while `threads.queuedMessages.delete` cancels a
  single queued row, core has no durable per-group admission limit)
- **Workaround:** Subagents stores queued runs in its own SQLite table, drains
  them synchronously inside a transaction when working slots open, and defers
  each run's timeout clock until BB starts its turn
- **Possible API:** `threads.spawn({ concurrencyGroup: { key, limit } })`,
  letting core manage per-group queuing with native queue cards and reload
  durability

## Turn-scoped assistant output and turn-end continuation signal

- **Status:** not filed
- **Tested on:** BB 0.49.0 / Subagents builds against SDK 0.6.99
- **Use case:** Subagents extracts a worker's full report when it finishes and
  avoids archiving a worker whose turn ended only because BB is about to start
  an automatic follow-up (such as after `update_environment_directory`)
- **Limit:** `threads.output` returns only the last top-level `agentMessage`,
  dropping earlier reports when a worker runs a trailing tool call and emits a
  closing stub or stop token. `thread.idle` fires before BB enqueues turn-end
  follow-ups and includes no indicator that a continuation turn is pending
- **Workaround:** Subagents pages `threads.events.list` across up to 3 recent
  top-level turns to classify and recover substantive assistant messages, waits
  1.5 seconds before checking `threads.get` and `queuedMessages.list`, and
  matches `system/operation` `environment_directory_update` rows with a
  60-second grace window
- **Possible API:** a turn-scoped `threads.output({ threadId, scope: "last-turn" })`
  returning all top-level assistant messages for the latest turn, and a
  `continuationPending` boolean on `thread.idle` payloads

## Subscribe to thread events for selected threads

- **Status:** not filed
- **Tested on:** BB 0.49.0 / Subagents builds against SDK 0.6.99
- **Use case:** Subagents tracks progress and completion only for worker threads
  it spawned, without waking on every user thread's streaming events
- **Limit:** `bb.events.on("experimental_thread.events")`, `thread.idle`, and
  `thread.failed` invoke the plugin's handlers for every thread in BB, causing
  over 100,000 calls across unrelated threads
- **Workaround:** Subagents keeps an in-memory `Map<threadId, runId>` of
  working worker threads and returns immediately on map misses
- **Possible API:** an optional filter on `bb.events.on(name, handler, { filter: { originPluginId } })`
  so core skips handler dispatch for unrelated threads

## Keep composer settings editable while a plugin question is pending

- **Status:** not filed
- **Observed:** BB 0.49.0 / Workstreams builds against SDK 0.6.5
- **Use case:** Workstreams shows its question card above the composer and lets
  the user choose a model for the next message while answering
- **Limit and evidence:** BB's `FollowUpPromptBox` hides the composer and
  disables its model and permission pickers whenever `pendingInteraction` is
  present. Composer banners and `PluginPendingInteractionProps` have no option
  to keep those controls editable. `useComposer().setSelection` accepts the
  choices, but the user cannot open the disabled native pickers
- **Workaround:** Workstreams shows the composer with scoped CSS and portals
  the published `experimental_ProviderModelPicker` and
  `experimental_PermissionModePicker` into the disabled controls' positions.
  Changes call the bound composer's `setSelection`. The plugin restores the
  native controls when its question closes and preserves plan-mode and
  inherited permission restrictions. This depends on BB's composer markup
  and accessible control names
- **Possible API:** a pending-interaction presentation option that keeps the
  composer visible and its settings editable while sending waits for the
  answer, with read-only and plan-mode restrictions enforced by BB

## Thread-pane geometry for floating UI

- **Status:** not filed
- **Observed:** BB 0.49.0 / host SDK 0.6.134; Quick Actions plugin pins SDK
  0.6.133
- **Use case:** a floating quick-actions menu belongs at a configurable corner
  of the open thread's chat content and must follow sidebar, window, and
  split-pane resizing
- **Limit and evidence:** `experimental_appOverlay` supplies no props and BB
  supplies no positioning, visibility, focus, or responsive behavior.
  `useBbContext()` identifies the route's thread but exposes no content
  rectangle. A fixed overlay can otherwise anchor only to the app viewport,
  which places it outside the thread content when the sidebar is visible
- **Workaround:** observe `[data-scroll-footer]` and its closest
  `[data-thread-window]`, position from their rectangles, and update through
  ResizeObserver and window resize events. The plugin therefore depends on
  internal app DOM selectors that the SDK does not cover
- **Possible API:** an `experimental_threadOverlay` slot with `threadId`,
  focused pane identity, and a thread-content anchor rectangle, or an
  app-overlay hook that returns the current thread surface's rectangle and
  visibility

## Safe retirement of multi-checkout environments

- **Status:** not filed
- **Observed:** BB 0.48.0 / host SDK 0.6.100; Workforest plugin pins SDK
  0.6.9. BB source at `40c09df74e` was inspected; the proposed APIs have not
  been implemented or tested
- **Use case:** retire a provider-created Workforest workspace after its last
  thread archives, without deleting a member checkout or task lane used by a
  different BB thread
- **Limit and evidence:** the environment provider's `remove` receives one
  environment, while `environmentHasLiveThreads` checks threads attached to
  that environment ID. The plugin's delegated task lanes use separate unmanaged
  environments. BB's `findEnvironmentPathClaim` compares exact paths, not
  overlapping paths; a check of thread or environment lists before deletion
  cannot prevent a later attachment. Core runs `.bb-env-teardown.sh` for an
  owned path before invoking the provider's `remove`, so the provider cannot
  refuse that hook on a failed Workforest safety check
- **Workaround:** retain Workforest checkouts and leave deletion to an explicit
  user operation. A clean Git status is not evidence that external processes
  have stopped using a checkout
- **Possible API:** a durable cleanup reservation covering an explicit set of
  host paths and their descendants, acquired atomically against live, stopping,
  starting and concurrently attaching or unarchiving threads. It must include
  task paths outside a workspace root, block conflicting admission until cleanup
  finishes, and recover safely after restart. A provider pre-teardown admission
  step should refuse or defer before any teardown hook runs, with a durable
  failure reason. Define path normalization, symlinks, cancellation, retries,
  machine removal, and behavior when a provider or host is unavailable. This
  protects BB-managed activity, not uncooperative external filesystem users

## Rich plugin content for plugin-sent thread messages

- **Status:** not filed
- **Observed:** BB 0.48.0 / host SDK 0.6.100
- **Use case:** the Subagents plugin delivers run lifecycle notifications
  (completed, failed, user takeover, return control) into the calling thread
  and wants each one to render as a live status card (badge, title, control
  state) rather than plain text
- **Limit and evidence:** message directives and message blocks render only in
  assistant-role messages. `apps/app/src/components/thread/timeline/
  ConversationMessageContent.tsx` passes `messageDirectives` to MarkdownPreview
  only in `AssistantConversationMessage`; user messages render through
  `CollapsibleMessageText` verbatim. `threads.send` has no role option, so a
  plugin notification is always user-role — an appended `::name{...}`
  directive renders as literal text (verified live against BB 0.48.0, where a
  builtin `::inline-vis{...}` in a user message also rendered literally), and
  `PluginUi` offers no timeline-item API, while provider extension items
  require registering an agent provider bridge
- **Workaround:** notifications stay plain text; run status is surfaced through
  the thread-header badge, the sidebar thread-row glyph, and the panel run list
  instead
- **Possible API:** directive processing for plugin-sent messages (or a
  `senderPluginId`-gated variant), or a `PluginUi.addThreadItem(threadId, kind,
  payload)` API that renders through the plugin's `experimental_timelineRenderer`

## Server-managed secret fields and runtime provider removal

- **Status:** not filed
- **Observed:** BB 0.48.0 / host SDK 0.6.100; public SDK 0.6.59 contracts
- **Use case:** a built-in Sandbox relay generates its connector key and can be
  enabled/disabled without reloading worker-management handlers
- **Limit and evidence:** `settings.define` has secret storage but no hidden or
  server-managed field presentation; `experimental_serverAccess.register`
  returns void and has no unregister operation. Registering another CLI root in
  the same plugin is also rejected as a duplicate CLI registration
- **Workaround:** generated identities live in a private plugin database with
  mode 0600, not an editable settings descriptor; existing native secret files
  are read only for migration. One persistent provider follows the service;
  disabling resolves an Automatic selection to Direct so the disabled provider
  cannot be chosen again by core fallback. Relay CLI subcommands join the
  existing `vercel-sandbox` command
- **Possible API:** server-only secret storage or a hidden managed descriptor;
  a provider registration handle with `dispose()` and a configuration recheck

## Optional native dependencies in backend source compilation

- **Status:** not filed
- **Observed:** BB 0.48.0 / host SDK 0.6.100
- **Use case:** bundle standard ssh2's Node-crypto path alongside a frontend
  whose test tooling needs optional prebuilt platform bindings
- **Limit and evidence:** BB compiles backend source again during plugin load.
  A resolvable `cpu-features` package leads to a rejected native `.node` import.
  Dependency exclusion must apply to runtime compilation as well as explicit
  builds; public `bb plugin build` exposes no dependency-exclusion option
- **Workaround:** generate the pinned standard ssh2 runtime with only its optional
  native accelerators disabled and include library licenses; BB and the standalone
  relay both consume that runtime. Transport and native-auth integration tests
  run against the generated code. No BB source changes are required
- **Possible API:** an audited optional-native dependency exclusion in the plugin
  manifest, applied consistently to explicit builds and runtime compilation

## Per-launch machine access selection and conditional settings writes

- **Status:** not filed; not required for the bounded Vercel UI
- **Observed:** released BB 0.48.0 / host SDK 0.6.100; public npm SDK
  0.6.99 and the plugins' 0.6.54/0.6.59 public contracts inspected
- **Use case:** create a fresh Vercel machine through a user-owned relay without
  changing unrelated new-machine launches or overwriting another settings editor
- **Limit and evidence:** machine bootstrap selects the server-access provider
  from `generalSettings.defaultMachineAccess` and retains it on the host;
  public machine/thread creation inputs expose no per-launch access selector.
  `sdk.system.updateGeneralSettings` requires the complete general-settings
  record and has no expected revision, unlike UI preference writes
- **Workaround:** the Sandbox UI requires an explicit global-default action,
  checks the expected current selection, saves the previous value privately,
  and offers restoration only while its own bridge is still selected. It
  preserves the latest other settings and warns against concurrent settings
  edits. Preparing or connecting a relay never changes the default
- **Possible API:** optional `serverAccessProviderId` on machine launch and
  composition selection; partial general-settings patches with expected revision

## Provider-neutral authenticated ingress for user-owned server access

- **Status:** rejected implementation direction; not filed or required for the
  [Phase 2 plugin-only machine boundary](vercel-access-phase2.md)
- **Observed:** installed BB 0.46.1 / host SDK 0.6.59; existing Vercel plugin
  pins 0.6.54; public registry SDK 0.6.94 declarations also inspected. Latest
  source at [bec24f2f8d6](https://github.com/get-bb/bb/commit/bec24f2f8d6da1877863dfa9155cf3867ea1ab18)
  declares 0.6.98, not the installed/released contract
- **Use case:** a local plugin opens an outbound tunnel to a user-owned relay;
  a user-owned gateway authenticates individually scoped/revocable machine
  access without a hosted BB account, while BB/database remain local
- **Limit and evidence:** public `experimental_serverAccess` grants contain
  `{ id, serverUrl, headers? }`, not a trusted core principal. Public
  `server.loopbackBaseUrl` reaches ordinary trusted-localhost APIs. In
  [request context](https://github.com/get-bb/bb/blob/bec24f2f8d6da1877863dfa9155cf3867ea1ab18/apps/server/src/request-context.ts)
  and [host enrollment](https://github.com/get-bb/bb/blob/bec24f2f8d6da1877863dfa9155cf3867ea1ab18/apps/server/src/internal/hosts.ts),
  local enrollment-key minting and remote machine/gate identity are distinct.
  Proxying remote requests into loopback does not preserve that distinction.
  The newer SDK's `internal_DO_NOT_USE_openTunnelIngress` is explicitly
  Connect-only, and its [implementation](https://github.com/get-bb/bb/blob/bec24f2f8d6da1877863dfa9155cf3867ea1ab18/apps/server/src/services/connect-next/tunnel-ingress.ts)
  verifies Connect assertions and marks requests remote. No supported external
  plugin API attaches a provider-neutral principal or cross-checks an access
  grant's host against the native daemon/enrollment credential. Core removal
  can also skip provider release if the plugin is unavailable: cloud grant
  expiry/startup reconciliation cannot rely solely on lifecycle callbacks.
  Grants have no native credential-refresh callback. Stable provider credentials
  can avoid replacement, but worker reconfiguration after rotation must be
  demonstrated: enrolled bootstrap does not automatically deliver new headers
- **Workaround:** Phase 2's exact native machine route/method/upgrade bridge
  preserves core bearer/session authentication and denies owner/local-only
  dispatch before loopback. Transport credentials provide installation-level
  admission, explicitly not native-host equality. Its local SSH/WS prototype
  requires no core/SDK changes. The original fixed-fixture foundation remains
  separate. No trusted gate headers, internal hooks or Connect IDs are used
- **Historical possible API, not requested or required:** machine-only
  `server.experimental_openAuthenticatedIngress({ verify })` returning a
  private listener/close handle. Verification returns null or a typed
  `{ kind: "machine", hostId, grantId, scopes }` from provider assertions.
  Core owns out-of-band remote principal attachment, a versioned machine-only
  bootstrap/runtime route policy, host equality with enrollment/session/
  daemon credentials, denial of owner/local-only APIs, and HTTP/WS lifecycle
  cancellation including active-stream revocation by grant. Do not simply
  publish the existing Connect-only method unchanged. Owner/browser ingress
  needs separate approval and a session/Origin/CSRF contract
- **Details:** [Phase 0 report and exact endpoint inventory](vercel-access-phase0.md)

## Provider-neutral worker preview sharing

- **Status:** not filed; not required for the independent transport probe
- **Observed:** BB 0.46.1 / SDK 0.6.59; same restriction in public 0.6.94 and
  [latest backend contract](https://github.com/get-bb/bb/blob/bec24f2f8d6da1877863dfa9155cf3867ea1ab18/packages/plugin-sdk/src/backend-contract.ts)
- **Use case:** authenticated Vercel worker previews should go directly from
  a user-owned gateway to the worker, without laptop transit or Connect
- **Limit and evidence:** `hosts.ensureSharedPortTunnel` returns the daemon's
  trusted gate label/baseDomain; `declareSharedPorts` requires trusted machine
  credentials. The plugin cannot select a different credential issuer/gate,
  or register a provider-owned preview transport into native unified sharing
- **Workaround:** plugin-owned preview controls and scoped provider URLs, with
  independent origin authentication/revocation. Do not present these as native
  shared ports or silently fall back through the laptop
- **Possible API:** a preview/share provider registration that resolves typed
  host/port targets to scoped URLs with availability, expiry, revoke, and
  lifecycle signals; core retains target ownership while the provider owns
  transport/authentication. Keep this separate from server-access grants

## Typed host RPC is not a live duplex transport

- **Status:** not filed; no SDK addition needed for the Phase 1 probe
- **Observed:** BB 0.46.1 / SDK 0.6.59; toolbelt Vercel plugin at its committed
  SDK 0.6.54 and Sandbox 3.5.1 pins
- **Use case:** carry a sustained outbound relay tunnel without buffering an
  entire command before delivering its output
- **Limit and evidence:** typed host calls return schema-validated JSON results,
  not a duplex byte-stream lease. Toolbelt's `bb-plugin-vercel-sandbox/host.ts`
  `exec` accumulates output; `host-contract.ts` caps that string at 131072
  characters, not a streaming byte budget.
  Sandbox 3.7 writable stdin does not change this host RPC return contract
- **Workaround:** use an independently managed outbound streaming transport,
  initially to the harmless fixture. Keep host RPC for bounded management
  commands, not tunnel data. It is unnecessary to change the existing Vercel
  plugin or SDK pins for the local foundation
- **Possible API:** only if a concrete host-stream consumer needs it later,
  a cancellable typed byte-stream lease with backpressure, bounded queues,
  lifecycle disposal, and explicit host ownership; no request is made here

## Route inline Markdown file links outside a workspace

- **Status:** not filed
- **Observed:** BB 0.46.1; plugin pins SDK 0.6.5, running app SDK 0.6.59
- **Use case:** a Workstreams recap links to a local backup outside the thread's
  checkout, and the link should open the host file in BB's preview panel.
- **Limit:** `Markdown.experimental_document` accepts workspace and thread-storage
  targets, but no host identity or link resolver. BB's
  `buildMarkdownDocumentLinkRouting` delegates out-of-root paths to the ambient
  timeline handler; a composer card without that handler renders an anchor whose
  activation does not open the file. `experimental_FileLink` supports explicit
  host targets, but `Markdown` does not expose custom anchor rendering.
- **Workaround:** Workstreams captures ordinary clicks on the renderer's `file:`
  anchors and calls `experimental_openFilePreview` with an explicit host target
  for out-of-workspace paths. The Markdown stays intact, including formatting
  across links; workspace links, other URLs, and modified clicks keep the host
  renderer's behavior.
- **Possible API:** an optional `hostId` in `Markdown.experimental_document` that
  resolves absolute paths outside its root, or a typed file-target resolver for
  Markdown anchors.

## Parse Markdown in frontend rendering tests

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5 and 0.6.15
- **Use case:** Workstreams recap tests need to verify that file destinations
  with spaces render as clickable links, including workspace-relative paths.
- **Limit:** the frontend harness's `Markdown` component puts its source in a
  plain text div. It cannot expose invalid Markdown destinations or verify
  anchors and their file routing.
- **Workaround:** rendering tests use `react-markdown`, the parser BB uses,
  and assert anchors alongside the document context passed to the host. Live
  app checks verify that activation opens BB's file preview.
- **Possible API:** a frontend harness option that uses BB's Markdown parser
  and records file navigation through the supplied document context.

## Replace or resize the recent-thread list on a phone's Home screen

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.9
- **Use case:** Workstreams puts Up Next and the user's threads grouped by
  workstream on the phone Home screen, in place of BB's flat Recent list, and
  wants that content to use the whole scroll area under the top controls.
- **Limit:** `homepageSection` renders after the native list inside
  `RootComposeCompactHome`'s scroll viewport, under a host heading taken from
  the registration's `title`. No slot replaces or hides the list, and BB sets the
  viewport's `top` inline (the larger of 56px and the region height minus the
  composer height minus 5.5 rows), rewriting it in a `ResizeObserver`, so only a
  band about 354px tall above the composer scrolls; the space above is blank. A
  60px spacer offsets the content, and newer builds also bottom-justify it (a
  `min-h-full flex-col justify-end` wrapper). A section cannot omit the host
  heading, and wide windows still mount it.
- **Workaround:** the section finds out where it mounted and, inside the compact
  viewport, a stylesheet scoped by `:has([data-ws-home="takeover"])` hides
  `[data-root-compose-mobile-recents]` and the offset spacer, overrides the inline
  `top` with `!important`, top-aligns the content, and hides the section's heading.
  Where the viewport isn't found the section renders below BB's list. This
  depends on the `data-testid` values and the list's data attribute, and on
  `:has()`.
- **Possible API:** a slot that supplies the home list (`homeThreadList`, as
  `threadList` does for the sidebar) so BB hosts the scroll area and composer
  spacing itself; or `homepageSection` options for placement (`replace-recents`,
  `top`, `bottom`), an optional host heading (`title: null`), and per-layout
  rendering (`layouts: ["compact"]`) so a section can skip wide windows without a
  hidden mount.

## Contribute pickers to the New thread composer's picker row

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.9
- **Use case:** Workstreams adds a Workstream picker and a Product or feature
  picker beside BB's project, environment, branch and permission pickers.
- **Limit:** there is no slot in that row. The plugin finds the project chip's
  parent (`[data-promptbox-project-control]`) and inserts an anchor into it, so
  its chips cannot take part in BB's overflow rules (full and compact labels,
  the `promptbox-shell` container breakpoints). BB's own chips are `shrink-0` or
  squeeze only to their icons, so whatever the plugin's chip cannot give up is
  painted over a neighbor. On a 390px phone BB's row is already full with a
  project selected: its chips need about 263 of the row's 271px.
- **Workaround:** on wide screens the chips shrink first (a higher shrink factor
  than BB's, ellipsized labels, an icon-wide floor). On phones the row is left
  to BB and one route chip takes a line of its own in the New thread banner,
  opening a two-tab sheet.
- **Possible API:** a composer picker contribution (id, label, compact label,
  icon, value, options, selection handler) that BB renders in its own row and
  budgets with its own compact rules, so a plugin picker gets the same
  placement, labels and touch sizing as a built-in one.

## Attach plugin data to every submit of a composer

- **Status:** not filed
- **Tested on:** BB 0.52.0 / Workstreams pins SDK 0.6.216 (host SDK 0.6.321; first seen on BB 0.44.0 / SDK 0.6.5)
- **Use case:** Workstreams' New thread banner (`NewThreadRouting.tsx`) shows a
  workstream for the draft (picked by hand or classified) and needs the server's
  `message.dispatch` hook to file the new thread with that workstream, whichever
  way the user submits.
- **Limit:** `experimental_data` reaches dispatch hooks only when a plugin
  calls `composer.submit(options)`. A plugin cannot attach metadata to a
  user-initiated send: BB's Enter handler calls `onSubmit` directly
  (`PromptBoxInternal.tsx` `submitPrompt`) without dispatching a native
  `submit` event, and BB can mount or replace `form[data-promptbox]` after a
  loading placeholder. The composer SDK omits both a pre-submit hook and
  standing submission metadata.
- **Workaround:** `NewThreadRouting.tsx` delegates capture-phase `submit` and
  plain-`Enter` `keydown` listeners to the local
  `[data-app-composer-role="primary"]` shell so form replacement and keyboard
  sends both submit through `composer.submit(options)` with routing metadata
  (leaving Shift+Enter, IME composition, coarse-pointer keyboards, and open
  menus or typeahead popovers to BB). The banner also sends each draft's text
  and workstream to the plugin server (`draftIdentity`) as the user types. If
  BB sends through a host callback that bypasses both DOM events, Workstreams'
  `message.dispatch` hook matches the first message to that saved draft in
  `ComposedDrafts`, waiting up to 10 seconds when `draftIdentity` finishes
  after dispatch. Identical drafts in two windows can still match either
  thread, and the capture listeners depend on BB's internal composer markup
  (`[data-app-composer-role="primary"]`, `form[data-promptbox]`,
  `[data-promptbox-typeahead-menu]`).
- **Possible API:** `composer.setSubmissionData(json | null)`, scoped to the
  calling plugin and cleared with the slot, that BB attaches as
  `experimental_submission` to every submit of that composer; or an
  `onBeforeSubmit(listener)` pre-submit hook that returns metadata for the
  submit.

## Place composer content below the prompt box

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** New work's suggestion row (Send to a thread) and Debug section
  belong under the composer in BB's New thread view, where Workstreams' former
  New work dialog put them.
- **Limit:** a composer `banner` renders above the prompt box, and no slot
  renders below it.
- **Workaround:** on the New thread view both stay in the banner, above the
  prompt box; only the Product or feature chip is portaled into the picker row
  (see Contribute pickers to the New thread composer's picker row).
- **Possible API:** a banner `placement: "above" | "below"` option, or a
  `composerFooter` slot with the same `useComposer()` scope.

## Plugin utility classes on content portaled into host DOM

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.9
- **Use case:** a plugin component portals into a host element (the picker row),
  and styles itself with Tailwind classes.
- **Limit:** the build scopes every plugin utility to plugin roots
  (`:where([data-bb-plugin=<id>], [data-bb-plugin-root]:not([data-bb-plugin]))`),
  so a utility BB's own stylesheet doesn't also define silently does nothing on
  portaled content. Nothing says so.
- **Workaround:** the anchor element is marked `data-bb-plugin-root` and
  `data-bb-plugin`, which makes the content a plugin root.
- **Possible API:** a portal helper that returns a scoped host element, or
  scoping utilities by a class prefix instead of ancestry.

## Copied UI primitives drift from the running BB

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.9
- **Use case:** plugin pickers and dialogs should look and behave like BB's.
- **Limit:** `components/ui/*` in a plugin are copies of BB's shadcn wrappers
  (`bb plugin` registry), so they pin one BB release's behavior. For example,
  the copied `responsive-overlay.tsx` lacks the bottom safe-area padding BB
  0.44.0's own drawer has, so a plugin's sheet sits under the home indicator
  until it adds the padding itself.
- **Workaround:** `.ws-route-sheet` pads its bottom by
  `env(safe-area-inset-bottom)`.
- **Possible API:** export the primitives (Popover, Dialog, Drawer, Command)
  from the SDK so a plugin always renders the running BB's version.

## Unknown icon names draw a lightning bolt

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.9
- **Use case:** a plugin names an icon for a Catalog product or feature.
- **Limit:** `Icon` takes any string. A name outside BB's registry (`Tag` is not
  in 0.44.0's) draws BB's lightning-bolt fallback with no warning, in the build,
  in tests, or at runtime. The identity chip, its list and two other surfaces
  drew bolts until the icon was declared.
- **Workaround:** declare the icon in `bb.branding.experimental_icons` and use
  its namespaced name; a test checks that each declared icon ships a themable
  SVG under the name the UI uses.
- **Possible API:** a development warning for an unregistered name, or
  `isIconName()` so a plugin can check.
- **Rechecked:** BB 0.48.0, Plugin SDK 0.6.5. Still silent, and the names
  aren't published: Workstreams' queue asked for `Reply` (fallback
  `CornerUpLeft`) and drew a bolt; neither exists. The usable names
  (`ArrowTurnBackward`, `ChevronLeft`, `MoreHorizontal`) came from reading the
  running app's JavaScript bundles. An `experimental_iconNames()` list would
  also do.

## Select newly registered projects after catalog propagation

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.9
- **Use case:** register a Workforest checkout and select it in the composer
  without asking the user to repeat the selection.
- **Limit:** the composer reconciles project IDs against its sidebar navigation
  catalog; a successful `projects.create` can precede that catalog's realtime
  update, so `composer.setSelection` can return the previous or personal project.
- **Workaround:** retry a returned project mismatch up to six times with 400 ms
  pauses, preserving the complete requested selection. Thrown host errors remain
  immediate failures; exhausted retries keep the picker open.
- **Possible API:** a project-catalog synchronization barrier, or selection that
  resolves a requested project from the server before catalog reconciliation.

## Repository scopes within multi-repository environments

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.9
- **Use case:** coordinate a Workforest workspace while inspecting Git changes
  and PRs in its member repositories.
- **Limit:** environment metadata exposes one branch and Git-repository identity;
  the SDK provides no repository-context selector for native Git surfaces.
  `ComposerSelection.environment` also ignores provider inputs, so a checkout
  shortcut cannot directly seed the provider's input form.
- **Workaround:** workspace-root coordinator threads delegate to ordinary
  repository-scoped child threads, using Workforest task worktrees for isolation.
  A plugin-owned composer picker selects existing roots or member checkouts and
  registers projects automatically. Workspace roots retain filesystem context;
  native Git integration remains in repository threads. Walkthrough uses a
  read-only host entry for absolute excerpts outside the conversation's workspace:
  `environments.diffPatch` accepts an environment ID and paths, not a repository
  root, so it cannot compare a different checkout from a coordinator thread.
  The host entry resolves the excerpt's Git root and reads the patch and revisions
  there; absolute file links use explicit host targets.
- **Possible API:** environment repository inventory with explicit Git operation
  targets, and a composer selection contract that can seed provider inputs.

## Render delivered plugin tool results inline

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** show an answered question as readable Q&A in the generated
  “Delivered AskUserQuestion result” message instead of transport JSON
- **Limit:** `GeneratedConversationMessage` renders its body with
  `MarkdownPreview` directly, bypassing plugin message directives. The form
  timeline renderer covers the original form, not the detached result delivery
- **Workaround:** an app overlay observes mounted transcript rows, validates the
  exact question-result envelope, and portals a Q&A component beside the retained
  host content. Scoped CSS hides only that transport body. Unmount restores the
  original body; malformed or unrelated content is left untouched. This depends
  on host DOM structure and can briefly show raw text during mount
- **Possible API:** a renderer for generated system messages matched by
  `systemMessageKind` and originating plugin/tool, with typed retained payloads
  and a host-owned fallback

- **Additional use case:** Subagents forwards a worker's final output through
  `threads.send`. Reply blocks in that notification appear literally because
  user/generated messages do not activate `experimental_messageBlock`; the SDK
  contract explicitly restricts it to assistant messages. `Markdown` outside a
  block renderer also has no way to activate registered block renderers.
- **Additional workaround:** Workstreams observes mounted notification rows,
  reads the complete saved delivery, checks its run identity against Subagents'
  `list` RPC, and renders the reply with its existing component. It hides the
  original body only after the replacement mounts and restores it on cleanup
  or a rendering failure. This depends on host row identifiers and DOM markup.

## Preserve plugin-message provenance in prompt history

- **Status:** not filed
- **Observed:** BB 0.48.1, Plugin SDK 0.6.5
- **Use case:** Workstreams classifies a thread from the user's requests, without
  treating a Subagents completion report as a new request or its transcript link
  as the thread's continuation source.
- **Limit:** Subagents delivers reports with `threads.send`; the resulting
  `client/turn/requested` event is attributed to the user, with no sender or
  plugin identity. `threads.promptHistory` exposes input and timestamps but no
  message origin, so the two cannot be distinguished from a user's own text.
- **Workaround:** recognize the Subagents delivery envelope and verify its run,
  owner, thread, title and output against Subagents' `list` RPC. If the run is
  no longer listed or the plugin is unavailable, retain the message rather than
  discard a possible user request.
- **Possible API:** persist the originating plugin and delivery kind on sends,
  expose that provenance and the originating event identity in prompt history,
  and preserve the actual source thread separately from text mentions.

## Keep a timeline card anchored while expanding

- **Status:** not filed
- **Observed:** BB 0.48.0, Plugin SDK 0.6.5
- **Use case:** Workstreams' read-only question card should expand below its
  disclosure without moving the card's top, even at the bottom of a thread.
- **Limit:** the timeline's scroll position keeper pins the conversation to the
  bottom when content grows, but the SDK does not expose its reading-position
  controls to timeline renderers or app overlays. In the running app, opening a
  tall card at the bottom moved its top upward by the card's added height.
- **Workaround:** none supported. Manipulating the host's private scroll element
  and synthesizing user scroll input can detach the bottom pin, but depends on
  implementation details and can interfere with real user scrolling.
- **Possible API:** a scoped timeline scroll controller that can preserve an
  element's top edge across a plugin-driven layout change, including while the
  timeline is bottom-attached, without simulating user input.

## Mount plugin content in the native thread conversation

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.9
- **Use case:** Workstreams wants to render a sticky thread goal as part of the native conversation, moving with its scroll position and reading active-thread data. Todo wants its list beside the live turn, sticking within the turn's extent as it scrolls: in a side gutter when the thread is wide, and inline with the turn when narrow, instead of in a composer banner.
- **Limit:** plugin slots include app overlays, thread-header actions, composer banners, and timeline renderers, but no scoped slot within the thread's message scroller. App overlays have no thread id or pane element prop.
- **Workaround:** a trusted app content script or React overlay locates host DOM by selectors and portals content into it. This depends on private markup, needs explicit split-pane safeguards, and can race pane remounts or scroll restoration. Todo measures `[data-message-column]` and `[data-scroll-footer]` and portals a fixed-position lane into the document body when the left gutter fits, vertically centered in the scroll area; below that width it stays a composer banner, because inline placement within the turn needs a host slot. The lane cannot follow a turn's top while scrolling: script repositions a fixed element after the compositor has scrolled the content, so it swims against the text, and the windowed timeline exposes no marker for the live turn.
- **Possible API:** a `threadContentHeader` slot rendered inside the message viewport with `threadId`, pane identity, scroll position/direction, and a host-managed sticky region. Todo would also use a slot that attaches to the active turn and exposes a right-gutter region beside it that collapses inline when the viewport is narrow.

## Preserve pending user questions across plugin reloads

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** a user should be able to finish answering a Workstreams question
  while another thread builds and reloads the plugin, without losing the card,
  partial input, or the agent's waiting tool call
- **Limit:** `plugin-runtime.ts` unload calls
  `pendingInteractions.interruptPluginInteractions(id)`, marking interactions
  `plugin-disposed`. Detached tool results are dropped. `ui.requestInput` offers
  neither a durable request ID nor a way for a new plugin generation to adopt
  the request and its waiter. The server log confirms questions dropped at
  exactly the reload timestamp. Removing the abort signal cannot prevent
  plugin-owned interaction disposal
- **Workaround:** Workstreams records unanswered questions in its own SQLite
  database before requesting native input. The composer restores orphaned cards
  after reload, retains partial input in per-tab session storage, and delivers
  recovered answers through `threads.send` as ordinary user messages. Recap
  enforcement stands aside while the durable question remains unresolved. Native
  waiting status and original tool-call continuity are not preserved; the
  frontend disappears briefly while its bundle reloads. Recovered delivery
  claims the record before sending to prevent concurrent-tab duplicates, but the
  SDK offers no idempotency key: a crash or ambiguous network failure during
  send cannot guarantee exactly-once delivery. This is recovery, not transparent
  native interaction persistence
- **Possible API:** `ui.requestInput({ durableKey, ... })` with
  `ui.adoptInput({ durableKey, describeSubmission })` on reload; retain the
  interaction, renderer state, expiry policy, and detached provider tool waiter
  across compatible generations. Distinguish reload from disable/uninstall,
  expose durable terminal results, and support idempotent answer delivery

## Provide projects and add items to the composer project menu

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** provide Workforest worktrees and workspaces as discoverable
  projects in the composer's native project menu, or add a “From Workforest…”
  action that opens a checkout picker and registers a project only when selected.
- **Limit:** the native `ProjectSelector` accepts existing projects and one
  core-owned create action. `ComposerCustomization` has no project-picker
  contribution surface.
- **Workaround:** Workforest adds a labeled new-thread composer `+` menu item. Its searchable popup creates or reuses an exact machine/path project,
  then calls `composer.setSelection` without navigating or submitting. It cannot
  sit inside or beside the native project menu through a dedicated SDK slot.
- **Possible API:** project source registrations with asynchronous discovery and
  resolve-to-project callbacks, rendered as host-owned menu groups; additive
  project-menu actions with labels, icons, and callbacks that can create/reuse
  and select a project while preserving the current draft.

## Preserve named fields in root-union tool schemas

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** Workstreams validates complete, review, and continuing recaps
  with different required fields using a Zod discriminated union.
- **Limit:** a root union can reach a Pi agent as an empty parameter object,
  although the server retains the union and rejects empty calls. Annotating
  the root as `type: "object"` does not ensure its variant properties remain
  visible to the model.
- **Workaround:** register a concrete object with all named fields and their
  state-specific descriptions, then parse the discriminated union before
  accepting the recap. Provider schemas expose the fields while server-side
  validation retains the state-specific contract.
- **Possible API:** preserve object-union fields across provider conversion,
  or reject registrations that a provider would expose with no parameters.

## Bound repeated failing tool calls within an active turn

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** Workstreams must stop a turn that repeats a failing tool call,
  including provider-side argument validation failures. Turn-end recap
  correction budgets do not apply while a turn remains active.
- **Limit:** the SDK exposes no per-tool failure hook or conditional stop for a
  specific turn. `experimental_thread.events` coalesces notifications once per
  second; `threads.stop` targets a thread rather than an expected turn ID.
- **Workaround:** read incremental event history for enrolled active threads,
  count five consecutive same-tool/same-error failures, verify the latest turn
  and active status, suppress recap corrections, then stop the thread. This is
  observe-and-stop protection, not an atomic veto: extra calls can run during
  notification and stop delivery, and a turn can change after the final check.
- **Possible API:** a tool-result hook covering validation failures with a
  terminate decision, or `threads.stop({ threadId, expectedTurnId })` plus
  uncoalesced failure notifications.

## Plugins render rows for the tools they register

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** Workstreams' `WorkstreamsRecap` tool records how a turn ended
  (complete or ready for review, a goal, the latest results, a review check,
  links). The recap card above the composer goes away when the conversation
  continues. The tool's timeline row is the natural place to keep the recap in
  the thread as a compact state, goal, and results card.
- **Limit:** `presentation.label` is static per tool, and
  `experimental_timelineRenderer({ kind: "tool" })` only covers tool items of
  providers the plugin registered. The app resolves a tool row's renderer by
  the thread's provider plugin (`{ kind: "tool", providerPluginId }` in
  `PluginTimelineRendererBody.tsx`), so the plugin that registered an injected
  tool is never consulted. Workstreams injects `WorkstreamsRecap` into threads
  owned by multiple provider plugins, so a provider-scoped renderer cannot own
  its timeline row.
- **Workaround:** the recap stays as Markdown in the generic tool output and is
  readable only after expanding the row. A BB-core tool-name special case would
  couple the host UI to a third-party plugin and is not a suitable plugin
  workaround.
- **Possible API:** let a timeline renderer register for a specific tool name
  or tool owner independent of the thread's provider, passing the call's
  arguments and output. Alternatively, let a tool result provide a validated
  row presentation and structured renderable payload; the host should keep
  ownership and fallback behavior explicit.

## Refresh a running session's tools

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** Workstreams changed `WorkstreamsRecap`'s `review` parameter
  from one string to a list of steps. Existing threads keep calling the tool
  with the schema their session was built with.
- **Limit:** `bb.agents.configure` selections, `registerTool` schemas, and
  instructions apply only when a provider session is next constructed (thread
  start, or resume after a daemon restart, environment switch, or provider
  restart). No SDK or CLI call rebuilds a thread's session or tells it that a
  plugin's tools changed. One Pi session kept the string `review` schema
  through several plugin reloads and sent a list as a JSON-encoded string.
- **Workaround:** BB validates every call against the current schema, so the
  current schema also accepts the earlier shapes (a single string or a
  JSON-encoded list for `review`). Reminders go only to sessions
  known to have the tool.
- **Possible API:** `bb.agents.refreshSessions({ threadIds })` or a
  registration flag that rebuilds affected sessions' tool sets at their next
  turn boundary, or a `tools.changed` signal that providers apply between
  turns.

## A hook before a turn completes

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** Workstreams asks each agent to end its turn with a recap or a
  question card. When a turn ends with neither, the plugin wants the agent to
  continue before the turn is shown as finished.
- **Limit:** completion is only observable (`thread.idle`, `turn/completed`).
  The turn's final reply is already visible, and the thread already shows as
  idle, before the plugin can respond.
- **Workaround:** an agent-only reminder starts a new turn, bounded per turn
  and guarded by an epoch and token checked in `message.dispatch`, so fresh
  user input overtakes it.
- **Possible API:** a `turn.completing` hook that can return
  `{ action: "continue", input }` once or a bounded number of times, before the
  turn is marked complete.

## Turn and pending-state facts for question forms

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** a turn that ends with an open question card ends properly, so
  Workstreams must not remind it. The card often comes from Workstreams' own
  `AskUserQuestion` tool, which opens `bb.ui.requestInput`.
- **Limit:** a plugin form opened from a detached tool call reaches
  `interaction.pending` with `turnId: null`. `threads.get` has no
  `hasPendingInteraction` (only `threads.list` items do), and no event reports
  that an interaction was resolved or cancelled.
- **Workaround:** a pending question with no turn is attributed to the latest
  `turn/started` event.
- **Possible API:** stamp forms opened from a tool call with that call's turn;
  add `hasPendingInteraction` to `ThreadResponse`; add an
  `interaction.resolved` event.

## Thread visibility in `configure`

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** Workstreams gives the recap tool to every user-facing thread,
  and leaves hidden worker threads without it.
- **Limit:** `PluginAgentConfigurationContext` has no `visibility` or
  `sectionId`, and `configure` is synchronous, so it can't fetch them.
- **Workaround:** every thread except side chats gets the tool. Hidden threads
  are excluded only from reminders, and Workstreams reads roles from its own
  SQLite snapshot of threads it has seen.
- **Possible API:** add `thread.visibility` and `thread.sectionId` to the
  configuration context.

## Events for section, title, and parent changes

- **Status:** not filed
- **Observed:** BB 0.44 and Plugin SDK 0.5.29 (Workstreams spike), still true
  in SDK 0.6.5
- **Use case:** Workstreams mirrors native sections as workstreams, respects
  titles the user sets, and nests threads under their parents.
- **Limit:** no event fires for section moves, section create, rename, or
  delete, title changes, or reparenting, including
  `experimental_thread.events`.
- **Workaround:** a reconciler polls `threads.list` and `threadSections.list`
  every 60 seconds and on page focus, then diffs against plugin state.
- **Possible API:** `thread.updated` with the changed fields, and
  `section.created`, `section.updated`, and `section.deleted` events.

## Title provenance and conditional title updates

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** Workstreams titles a thread with its goal from the opening
  request, seconds after the thread starts, while BB's own generator, the user,
  or an agent may title the same thread at the same moment. It must never
  replace a title it did not write.
- **Limit:** `ThreadResponse` says who wrote a title nowhere, and
  `threads.update` takes no precondition, so a title set between a plugin's
  read and its write is overwritten.
- **Workaround:** the plugin infers ownership from the sequence of titles it
  has seen (a change it did not write locks the title), and re-reads the thread
  inside its serial mutation queue immediately before writing, leaving a window
  of a few milliseconds.
- **Possible API:** `title` provenance on `ThreadResponse` (`generated`,
  `user`, `agent`, or the writing plugin's id), and an `ifTitle` precondition
  on `threads.update` that fails the write when the current title differs.

## Plugins call the user's AI service and model catalog

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5
- **Use case:** Workstreams makes short, frequent model calls of its own:
  summarizing each thread after a turn, suggesting a home for a new-thread
  draft while the user types (about 1 s budget), and proposing a workstream map
  (structured JSON, 5–15 s). The user wants to choose those models with BB's
  own UI, from any model their machine can reach.
- **Limit:** AI services run one way: a plugin registers a service with
  `bb.experimental_aiServices.register`, and BB calls it for its own tasks
  (`thread-title`, `commit-message`, `voice`) with BB's prompts, a 5-second
  limit, and one-line cleanup. `bb.sdk.system.testAiService` takes only a task.
  No API sends a plugin's prompt to the selected service. Separately,
  `experimental_ProviderModelPicker` lists only a provider's scoped catalog
  (Pi's `enabledModels`, 14 models here) with no way to supply a wider list,
  and running a picked model means spawning a hidden worker thread (about 6 s
  per call, against about 1.2 s for a direct completion).
- **Workaround:** a `bb.host` entry calls AI Gateway directly with the key Pi
  already has, for gateway models; other picks run in hidden worker threads.
  SDK 0.6.5's `ThreadSpawnArgs` has no output-schema or output-token-budget
  fields, and `threads.output` returns only text. Worker answers therefore use
  post-generation validation instead of constrained generation; their trace
  usage is unavailable rather than reported as zero.
- **Possible API:** `bb.sdk.ai.complete({ prompt, model?:
ProviderModelPickerValue, outputSchema?, maxTokens, signal })` returning text
  and nullable usage/reasoning metadata, that runs one tool-free completion
  through the chosen provider without a thread, plus a picker `catalog: "all"`
  (or a `models`
  prop) for providers whose scoped list is a subset of what they can reach.

## Choose where the open thread goes after archive

- **Status:** not filed
- **Observed:** BB 0.44.0; `PluginSidebarThreadActions.archive` returns `void`
  in Plugin SDK 0.6.5 and 0.6.15
- **Use case:** Workstreams' header Archive button should leave the user on the
  next waiting thread, as the recap card's Archive does (Up Next first, then the
  next row in the workstream), so clearing a queue takes one click per thread.
- **Limit:** `archive` hands the work to BB's flow and returns nothing. A
  plugin can't tell whether the archive happened, because the user can cancel
  the child-thread confirmation, and BB sends a viewer of the archived thread to
  the new-thread screen with no way to name another destination.
- **Workaround:** the header button accepts BB's destination. The recap card's
  Archive archives through the server (`threads.archive`) and calls `open`
  itself, which skips BB's confirmation dialog and Undo toast.
- **Possible API:** `archive` returns a promise of `{ archivedThreadIds }`, or
  null when the user cancels, and accepts an option naming the thread to open
  afterward, so BB keeps the dialog, toast, and pane handling.

## Add a property row to the thread info tab

- **Status:** not filed
- **Observed:** BB 0.44.0, Plugin SDK 0.6.5 and 0.6.16
- **Use case:** Workstreams gives each thread a Topic setting (Automatic by
  default, with the classifier's current result shown under it, or a topic the
  user picks). It belongs with the thread's other properties in the panel's info
  tab (Parent, Project, Environment, Directory), where users already look for
  and change what a thread is attached to.
- **Limit:** `PluginAppSlots` has no slot for that tab. `threadPanelAction` only
  adds an entry to the panel's new-tab launcher, which opens a separate tab, and
  `experimental_threadHeaderAction` places a control in the thread header.
- **Workaround:** the Topic control is a thread header action (`task-identity`)
  that opens a popover with Automatic and the topic list.
- **Possible API:** a `threadInfoRow` slot (id, label, icon, component receiving
  `{ threadId }`, optional order) that BB renders as a label and value row in
  the info tab, with the value component able to open its own popover the way
  the Parent row's picker does.

## Open a plugin page in a new BB window

- **Status:** not filed
- **Observed:** BB 0.46.1, Plugin SDK 0.5.29; the desktop behavior below is read
  from BB source at `f0898f707a`
- **Use case:** Walkthrough's reading view should open in a BB window of its own,
  so it can sit on a second display beside the thread.
- **Limit:** `useBbNavigate` has no way to open a window. BB's desktop app denies
  every `window.open` from an app window and hands http(s) URLs to
  `shell.openExternal` (`apps/desktop/src/desktop-window-factory.ts`), so the
  link lands in the system browser, and New window always loads the app root. A
  plugin cannot create a BB window at a route. The only plugin-owned route is a
  `navPanel`, which BB lists in the sidebar navigation, visible by default, so a
  page that exists to be shown on its own costs a sidebar row. Split panes can
  be started only by dragging a sidebar row.
- **Workaround:** the pane's expand button navigates the current window to the
  walkthrough's nav panel route, a full page with a Thread button back. The nav
  panel's root lists recent walkthroughs so its sidebar row is not a dead end.
- **Possible API:** `useBbNavigate().openWindow({ pluginId, path, subPath })`
  that opens a BB window (a popup in browsers) at a plugin route, a way to open
  a nav panel in a split pane, and a `navPanel` option to omit its sidebar row.

## Link to a plugin page or thread panel from a list row

- **Status:** not filed
- **Observed:** BB 0.46.1, Plugin SDK 0.5.29
- **Use case:** Walkthrough's sidebar list and "Earlier walkthroughs" starter list
  should be real links, so a row can open in a new tab or copy its address.
- **Limit:** `useBbNavigate` exposes only imperative `toPluginPanel` and
  `openThreadPanel`; the SDK has no function that returns an `href` for a plugin
  nav panel route or a thread panel, and no link component for them.
- **Workaround:** each row is a `<button>` that calls `toPluginPanel` or `openThreadPanel`.
- **Possible API:** `useBbNavigate().hrefForPluginPanel(path, { subPath })`, or a
  `PluginLink` component that renders an anchor and handles modified clicks.

## Stream tool-call arguments, and deliver thread events faster than once a second

- **Status:** not filed
- **Observed:** BB 0.48.0, Plugin SDK 0.5.29 (Walkthrough redesign)
- **Use case:** Walkthrough shows a part on the page word by word while the
  worker writes it, so the first words appear in well under a second and a
  figure appears as soon as its header is complete
- **Limit and evidence:** (1) a tool call's arguments are not exposed until the
  call is complete: the only incremental data are `item/agentMessage/delta`
  events, so the worker must write the part twice, once as chat text and once as
  the `walkthrough_write_part` call. (2) `experimental_thread.events` is
  debounced to about one event per second per thread, too slow to drive text
  that should move every 100-200 ms. (3) `experimental_codeFenceRenderer`, which
  would render the same fenced markup inside a thread, exists only in SDKs newer
  than the pinned 0.5.29
- **Workaround:** the worker writes ` ```walkthrough ` fences as a hidden
  chat message before the tool call. A background service uses the debounced
  event only as a wake-up and polls `threads.events.list` for
  `item/agentMessage/delta` every 120 ms (backing off while quiet),
  publishing the text so far on a realtime channel at most every 60 ms. The
  markup stays identical to what the fence renderer would receive
- **Possible API:** partial tool-call argument events (`item/toolCall/delta`
  with the JSON text so far) in `threads.events`; an undebounced or
  configurable-interval subscription to selected event types for a plugin; and
  the code-fence renderer slot backported with feature detection

## Incremental agent-message text from every provider

- **Status:** not filed
- **Observed:** BB 0.48.x, Plugin SDK 0.5.29, a Pi-provider worker thread
- **Use case:** Walkthrough shows a worker's message as it is written, so the first words appear in about a second
- **Limit and evidence:** the thread's event log holds exactly one `item/agentMessage/delta` per message, emitted when the message ends (6 deltas for 6 messages, 65 to 739 characters each). A plugin cannot tell a provider that streams from one that buffers, and on a buffering provider the preview arrives all at once after the whole message has been generated
- **Workaround:** the worker opens with a one- or two-sentence message before reading code, so something real is on screen within seconds whatever the provider does
- **Possible API:** a documented guarantee (or a capability flag per provider) that `item/agentMessage/delta` carries incremental text, and a `threads.events` field for whether the provider streams

## Staged changes and unchanged files in the environment diff APIs

- **Status:** not filed
- **Observed:** BB 0.48.x, Plugin SDK 0.5.29 (Walkthrough UAT: a repository with 11 staged files)
- **Use case:** Walkthrough must show a staged-only change, and the current lines of a file that has no diff (explaining existing code)
- **Limit and evidence:** `environments.diffPatch` and `diffFile` take `uncommitted`, `branch_committed`, `all` and `commit` targets; none names the index, and a file with no changes has no patch or side to read. In the UAT a staged-only change was reported as "No changes found" and a new staged file as "has no changes against HEAD"
- **Workaround:** a read-only host entry runs git itself (`git diff <base>` for the working tree, `git status --porcelain`, `git diff --numstat -M`), and BB's APIs are the fallback
- **Possible API:** a `staged` diff target, `includeUntracked` on `uncommitted`, and a `files.read`-like call that returns a workspace file at a revision (`HEAD`, the index, or the working tree)

## Retitle or replace a thread panel tab from inside it

- **Status:** not filed
- **Observed:** BB 0.48.x, Plugin SDK 0.5.29 (Walkthrough UAT round 2)
- **Use case:** the Walkthrough tab should read "Walkthrough: <title>" once the helper has named the walkthrough, whichever way the tab was opened, and the tab the starter lives in should become the walkthrough's own tab.
- **Limit:** a thread panel component receives `params` but cannot change them, rename its tab, or replace itself; `useBbNavigate().openThreadPanel` can retitle only a tab whose params match, from a component that was itself opened with those params. A tab opened from the + menu has empty params, so the starter renders the walkthrough inside its own tab and that tab stays titled "Walkthrough". The persisted tabs API (`threads.tabs.update`) can write a titled tab, but only for tabs the server adds itself.
- **Workaround:** the thread tool path writes a titled `plugin-panel` tab through `threads.tabs` when a walkthrough starts (so it also exists when no client is viewing the thread) and renames it when the plan arrives; a walkthrough started from the starter keeps the starter's tab, titled "Walkthrough".
- **Possible API:** `useBbNavigate().setThreadPanelTitle(title)` for the calling tab, and an `openThreadPanel({ replaceCurrent: true })` that swaps the calling tab's params.

## A header action that mounts without a thread view, and tab ids that are not derived by hand

- **Status:** not filed
- **Observed:** BB 0.48.x, Plugin SDK 0.5.29 (Walkthrough UAT round 2)
- **Use case:** when an agent tool starts a walkthrough while nobody is viewing the thread (or only another device is), the thread's Walkthrough panel must still lead to it.
- **Limit:** the only code that can open a panel is a component that is mounted in a client viewing the thread, so a walkthrough that began earlier is found only when someone loads the thread. The server can add a tab through `threads.tabs.update`, but the SDK has no helper for a plugin panel tab: its id is `plugin-panel:` + `encodeURIComponent("<pluginId>:<actionId>:<paramsJson>")` + `:none`, copied from what the host writes, and the bundled `tabs` types omit the `plugin-fixed` tabs that every thread carries, so a plugin has to round-trip tabs it cannot type.
- **Workaround:** `src/tabs.ts` reads the thread's tabs, appends or renames the plugin-panel tab with the host's own id, passes the other tabs through untouched, retries on a revision conflict, and never fails the walkthrough if the write is refused. The header action also opens a live walkthrough when a client first views the thread, and the starter shows a Continue card.
- **Possible API:** `threads.tabs.openPluginPanel({ threadId, actionId, params, title })` that is idempotent on the derived id, and bundled types that cover every tab kind the host returns.

## What a worker is doing between two messages

- **Status:** not filed
- **Observed:** BB 0.48.x, Plugin SDK 0.5.29 (Walkthrough UAT round 2: an 11 s silence while the helper read files)
- **Use case:** say honestly that the helper is reading while the page is quiet.
- **Limit and evidence:** `item/started` events carry an `item.type` (`commandExecution`, `reasoning`, `agentMessage`, ...) whose set and fields differ by provider; there is no provider-neutral "the agent read this file" event, so a plugin can count steps but not name files.
- **Workaround:** the tail counts `item/started` events that are not reasoning, messages or this plugin's own tools, and the pane says "Looking through the code · N steps so far". It does not claim a number of files.
- **Possible API:** a normalized `thread.activity` event (`read`, `search`, `run`, with a path when there is one) that is the same on every provider.

## Reply to a thread with BB's composer alone

- **Status:** not filed
- **Observed:** BB 0.48.0, Plugin SDK 0.6.5
- **Use case:** the Workstreams page shows one thread at a time as its recap
  card; Reply opens a composer in place of the card's actions, so the user
  answers without opening the thread.
- **Limit:** `ThreadChat` ships the composer only with the transcript
  (`variant: "full" | "compact"`); `"timeline"` is the transcript without it.
  There is no composer-only variant, and no standalone thread composer
  component, so a plugin can't offer BB's composer (model and permission
  pickers, attachments, mentions, drafts) without the whole conversation.
- **Workaround:** a plain textarea that sends through the plugin server's
  `threadSend` RPC. It has no model picker, attachments, mentions, or saved
  draft, and its look is only an approximation of BB's composer.
- **Possible API:** `variant: "composer"` on `ThreadChat`, or a
  `ThreadComposer` component taking `threadId`, `initialText`, `onSent`, and
  `onCancel`.

## Syntax tokens from BB's highlighter, and lazily loaded plugin code

- **Status:** not filed
- **Observed:** BB 0.48.0 / host SDK 0.6.100; Walkthrough builds against SDK 0.5.29
- **Use case:** a figure that draws its own gutter, markers, word-level diff
  overlay and row tints still wants syntax colour, from the same grammars BB
  uses, and wants to load only the grammars a file needs
- **Limit and evidence:** `experimental_SourceCode` and `experimental_Diff` render
  a whole viewer (their own gutter and rows), so they cannot sit inside another
  row layout; `experimental_useCodeTheme` returns a TextMate theme document but
  no tokenizer. A plugin's `bb.app` bundle is one `app.js`: BB's server serves
  only `app.js` and `app.css` from `dist/`, so a dynamic `import()` of a grammar
  cannot become a lazily fetched chunk
- **Workaround:** Walkthrough tokenizes in its server bundle with Shiki (grammars
  are lazily initialised modules there) and answers a `highlight` RPC, adding
  about 3 MB to `server.js` and nothing to `app.js`; the palette is its own
  rather than BB's code theme
- **Possible API:** a `tokenize(path, text)` call or hook returning per-line
  `{ start, end, scopes }` tokens from BB's highlighter, and either chunked app
  bundles served from `dist/` or an asset URL for plugin-owned lazy files

## Retire a workspace another tool created

- **Status:** not filed
- **Observed:** BB 0.48.0 / host SDK 0.6.100
- **Use case:** the Handoff plugin starts a successor thread in a Workforest
  worktree (`wf new`) so the work stays a real Workforest checkout, and wants
  that worktree to retire once its threads are done
- **Limit and evidence:** retirement belongs to an environment provider.
  `bb thread spawn --environment <path>` records an unmanaged environment
  (`environmentProviderId: null`), whose `lifecycle.retireAt` stays null, and
  `bb environment cleanup` refuses it with "Environment is not
  provider-managed". Handing the worktree to a provider instead requires that
  provider to have created it: `workforest-workspace` answers HTTP 409
  "Workspace source does not match the selected project" unless the project's
  source is a Workforest group root, and it declares `retireGraceMs: null`
  with a `remove()` that removes nothing
- **Workaround:** the handoff prompt carries `wf delete <repo>/<slug>` for
  whoever finishes the work; Workforest verifies the worktree is clean and
  integrated before removing it
- **Possible API:** attach an existing path to an environment provider so its
  retirement policy applies, or `bb environment retire <id> --when-idle` for
  unmanaged paths that runs a configured teardown command

## Token usage and cost on a finished turn

- **Status:** not filed
- **Observed:** BB 0.48.0 / host SDK 0.6.100
- **Use case:** a plugin that drives another thread (Walkthrough's hidden helper)
  wants to know what each request it sent actually cost: which model ran, how many
  tokens the turn billed, and what the gateway charged for it
- **Limit and evidence:** `turn/completed` carries only `{ status }`. Token counts
  arrive on a separate, inconsistently emitted `thread/tokenUsage/updated` whose
  `tokenUsage.total` is cumulative over the thread, so a turn's own usage is only
  recoverable by keeping the previous reading and subtracting; over 220 turns in 47
  worker threads that event appeared on 48 turns, and no event in any of them
  carried a cost. The model that ran is only on `client/turn/requested`, which a
  plugin has to correlate by sequence window. Walkthrough's first per-request record
  therefore stores four token fields it computes itself and leaves them null when
  the provider reported nothing
- **Workaround:** record the cumulative counters per walkthrough and take
  differences, treating a decrease as a provider restart (`addedUsage` in
  `src/service.ts`); price nothing, since tokens × a list price is an estimate and
  the gateway's `$0.0001` surcharge never appears
- **Possible API:** `usage` on `turn/completed` (input, cached input, output, and the
  billing cost the gateway already returns for the call), and the executed model id
  alongside it, so one event answers "what ran and what did it cost" without a
  sequence window or a local ledger

## A thread's complete timeline behind `ThreadChat`

- **Status:** not filed
- **Observed:** BB 0.48.0 / host SDK 0.6.100; public SDK 0.6.99 contracts
- **Use case:** Thread Export renders a whole thread through `ThreadChat`
  (`variant: "timeline"`, `layout: "document"`) and snapshots the resulting DOM,
  so a shared page shows bb's real markup instead of a re-implementation of it
- **Limit and evidence:** the host loads the latest 100 top-level rows
  (`THREAD_TIMELINE_DEFAULT_TOP_LEVEL_LIMIT`) and the transcript has no scroll
  anchor, so `useAutoLoadOlderRows` stays off and the only way to reach the rest
  is pressing the "Load older messages" button the surface renders.
  `ThreadChatProps` exposes neither `hasOlderRows` nor a way to ask for the next
  page, and `bb.sdk.threads.timeline` returns rows as data with no renderer
  attached, so a plugin cannot hand a complete transcript to the host component.
  The plugin finds the button by its English label and clicks it up to 80 times.
  A renamed control would end the loop with rows still unloaded, and nothing
  available to the plugin distinguishes that from a complete thread
- **Workaround:** label matching in `lib/transcript-stage.ts`, with a bounded
  page count that the panel reports as a truncated export
- **Possible API:** `ThreadChat` props `initialLoad?: "latest" | "all"` and a
  callback such as `onLoadProgress({ hasOlderRows, isLoadingOlderRows })`, or a
  renderer handle for `sdk.threads.timeline` rows

## Command palette registrations in the testing harness type

- **Status:** not filed
- **Observed:** BB 0.49.0 / host SDK 0.6.100; public SDK 0.6.5 testing harness
- **Use case:** a plugin test asserts its `app.commands.register`
  registrations — id, title, and that a command ships no `defaultShortcut` —
  through `loadPluginApp`
- **Limit and evidence:** the harness runtime collects `commands.register`
  registrations into `commandPaletteActions` and returns them, but the
  declared `CapturedPluginApp` type omits the field, so a typed test cannot
  read it (`bb-plugin-workstreams` tests/app/registration.test.tsx casts
  through `unknown`)
- **Workaround:** cast the captured app to a local structural type in the test
- **Possible API:** add `commandPaletteActions: PluginCommandRegistration[]`
  (with `defaultShortcut` normalized to `null`) to `CapturedPluginApp`

## Identify the focused thread surface for a modifier-held overlay

- **Status:** not filed
- **Observed:** BB 0.49.0 / host SDK 0.6.100
- **Use case:** Quick Actions opens a radial menu at the pointer while Option is
  held, and the menu acts on the thread in the surface the user is looking at
- **Limit and evidence:** the `experimental_appOverlay` slot receives no thread
  or pane identity, so a plugin overlay resolves its target from the route
  alone. With split panes the route names one thread while the pointer and the
  keyboard may be in another pane, and no SDK surface reports which pane holds
  focus. Quick Actions currently acts on the routed thread and is therefore
  ambiguous in split panes
- **Workaround:** none reliable; a DOM heuristic over `[data-thread-window]`
  rects is the only signal, and it is private markup
- **Possible API:** an app-overlay hook returning the focused thread surface
  (`focusedThreadId` plus its pane element), or a `focusedThreadId` prop on the
  overlay component

## Per-choice detail and a default choice on thread actions

- **Status:** not filed
- **Observed:** BB 0.49.0; Quick Actions pins SDK 0.6.133. Workstreams pins
  SDK 0.6.5, whose types predate `experimental_threadAction`, so it declares
  the slot's shape itself and registers only when BB provides it
- **Use case:** Workstreams registers its Snooze as a thread action
  (`workstreams/snooze`) whose choices are the user's presets. Added to the
  Quick Actions ring, it shows those choices as a band out of its slice. Both surfaces should match Workstreams' own Snooze menu,
  which lists each preset's wake time beside its name and marks the preset a
  plain Snooze takes with "(default)"
- **Limit and evidence:** `PluginThreadActionChoice` has only `id`, `label`,
  `icon`, `selected`, and `disabled`. A choice has nowhere to carry its wake
  time, and nothing marks a default; `selected` means the current value, which
  would draw a check beside a preset the thread is not snoozed for
- **Workaround:** BB's thread menus and the ring show preset names only.
  Workstreams sets the action's `detail` to the default preset's label, and
  Quick Actions treats the choice whose label matches an action's `detail` as
  its default. Two choices with the same label would both match; Quick Actions
  takes the first
- **Possible API:** `detail?: string` on `PluginThreadActionChoice`, shown as
  a muted trailing line or column, and `default?: boolean` (or
  `choices.defaultId`) naming the choice that running the action without a
  value takes

## A list-valued plugin setting

- **Status:** not filed
- **Observed:** BB 0.49.0 / Plugin SDK 0.6.133
- **Use case:** Quick Actions stores the ring's actions as an ordered list of
  thread action keys, which the user edits in its Actions settings section
  and an agent might set from the CLI
- **Limit and evidence:** `bb.settings.define` takes `string`, `boolean`,
  `number`, `select`, and `project` (`PluginSettingDescriptor`), and every
  declared setting renders in the host's Configuration group. A list would
  have to be a string holding JSON or a comma list, shown there as a raw text
  field beside the section that edits it properly
- **Workaround:** the Quick Actions server keeps the list in `bb.storage.kv`
  behind `ringActions` and `setRingActions` RPCs, and announces changes on a
  realtime channel so every window refetches. `bb plugin config` can't read or
  change it
- **Possible API:** a `list` setting type with an item schema, or a
  `hidden: true` flag that keeps a setting out of the generated form while
  `bb plugin config` and `useSettings` still reach it

## Dedicated header controls and menus on thread actions

- **Status:** not filed
- **Tested on:** BB 0.50.1 / host SDK 0.6.217; Workstreams pins SDK 0.6.216
- **Use case:** Workstreams places two compact controls in the open thread's
  header: an icon-only Archive button and a Snooze split button that snoozes
  with the default preset on click, opens a dropdown with presets and a
  **Custom…** dialog, and turns into a `Snoozed <time>` pill with **Wake now**
  while snoozed
- **Limit:** BB removed `app.slots.experimental_threadHeaderAction` from SDK
  typings and replaced it with `app.slots.experimental_threadAction` using
  `placement: "header"`. `ThreadDetailHeader.tsx` combines every plugin's
  header thread actions into one `SplitButton`: when files have uncommitted
  changes, Git's `Commit` action (`group: "git"`) appears on the button face
  and later groups go into its dropdown. Header thread actions also ignore
  `choices`, cannot render icon-only buttons or custom state pills, and move
  into the thread `⋯` menu on phones and narrow split panes (`< 560px`)
- **Workaround:** Workstreams registers `SnoozeHeaderAction` and
  `ArchiveHeaderAction` on the runtime legacy `experimental_threadHeaderAction`
  alias through a small local `.d.ts` declaration
  (`src/app/header/threadHeaderActionSlot.d.ts`) and accepts the
  `bb plugin build` deprecation warning
- **Possible API:** allow `placement: "header"` thread actions to opt into an
  independent header slot (icon-only or pill button), render `choices` in a
  split-button menu with an optional custom action trigger, and control narrow
  header collapse without sharing Git's `Commit` split button

## Info-tab part on `experimental_threadContextItem`

- **Status:** not filed
- **Tested on:** BB 0.50.1 / host SDK 0.6.217; Workstreams and Subagents pin SDK 0.6.216
- **Use case:** register a thread-scoped section or row once so BB places it in
  the desktop Thread Context Card, the narrow/phone composer banner, and the
  thread Info tab
- **Limit:** `ExperimentalThreadContextItemRegistration`
  (`packages/plugin-sdk/src/app-contract.ts`) accepts `banner` and `card` parts
  only. Plugins that need Info-tab parity register a second
  `app.slots.experimental_threadInfoRow` or `experimental_threadInfoSection`
  call with duplicate `id`, `group`, and `order` configuration (BB's own
  `docs/api_to_audit.md` lists adding `info` as a stabilization item)
- **Workaround:** Workstreams registers `workstreams-debug` in both
  `experimental_threadContextItem` and `experimental_threadInfoSection`
  (`src/app/index.tsx`), and Subagents omits an Info-tab section until `info`
  ships
- **Possible API:** add
  `info?: { row: ComponentType<ExperimentalThreadInfoProps> } | { section: ComponentType<ExperimentalThreadInfoProps> }`
  to `ExperimentalThreadContextItemRegistration`

## Non-revealing (ambient) rows in the Thread Context Card

- **Status:** not filed
- **Tested on:** BB 0.50.1 / host SDK 0.6.217; Workstreams pins SDK 0.6.216
- **Use case:** show a thread's Workstream row inside the Thread Context Card
  whenever the card is open for Git changes, a pull request, child threads, or
  subagents, without forcing the pinned card open on clean threads
- **Limit:** `ThreadContextCardContent` in `PluginThreadContextCard.tsx` runs a
  `MutationObserver` on `[data-thread-context-card-body]` and sets
  `cardHasContent = true` when any row renders a DOM node, so `isCardShown`
  evaluates to true (`state.cardRevealed || (pinned && state.cardHasContent)`)
  on every placed thread. Because Workstreams assigns a workstream to almost
  every thread, adding a Workstream card row forces the pinned card open on
  `1072px–1383px` panes and shifts the `760px` transcript off-center to the
  left
- **Workaround:** Workstreams omits the Workstream row from the Thread Context
  Card and renders **Workstream** and **Goal** in the thread **Info** tab
  (`src/app/thread/ThreadInfoRows.tsx`)
- **Possible API:** add `revealsCard?: boolean` (default `true`) on
  `ExperimentalThreadContextItemCard` so ambient rows render when the card is
  shown without setting `cardHasContent` on their own

## Transient target on `availability: "action"` panel tabs

- **Status:** not filed
- **Tested on:** BB 0.50.1 / host SDK 0.6.217; Subagents pins SDK 0.6.216
- **Use case:** clicking a run row in Subagents' Thread Context Card or banner
  opens or focuses the thread's single closable `Subagents` side-panel tab and
  navigates directly to that run's live transcript
- **Limit:** `ExperimentalOpenTabOptions`
  (`packages/plugin-sdk/src/app-contract.ts`) accepts transient `target` only
  for `availability: "fixed"` tabs, which users cannot close. Action tabs
  accept persisted `params`, and `createPluginPanelFixedPanelTab`
  (`packages/client-core/src/panel/fixed-panel-tabs-state.ts`) hashes
  `paramsJson` into the tab ID (`${pluginId}:${actionId}:${paramsJson ?? ""}`),
  so passing `params: { runId }` spawns a separate persisted tab per run
- **Workaround:** Subagents opens its parameterless `subagents` action tab and
  hands `{ threadId, runId }` out-of-band through a module-level store
  (`bb-plugin-subagents/src/run-selection.ts`) that `SubagentsPanel` consumes
  once on render
- **Possible API:** accept transient `target` on `availability: "action"` tabs
  without altering the tab's persisted `params`-based ID, or add a
  `singleton: true` / `instanceKey` option for action tabs

## Folded-section summary on `experimental_InfoSection`

- **Status:** not filed
- **Tested on:** BB 0.50.1 / host SDK 0.6.217; Subagents pins SDK 0.6.216
- **Use case:** when a user folds the `Subagents` section in the Thread Context
  Card on a thread with 12 runs (2 running, 1 queued), show the active counts
  beside the collapsed heading
- **Limit:** `InfoSectionHeading`
  (`apps/app/src/components/secondary-panel/info/info-list.tsx`) hides both
  `accessory` and `trailing` while collapsed (`collapsed ? null : accessory`),
  rendering `label` and `count` only
- **Workaround:** Subagents passes `count={orderedRuns.length}` and
  `accessory={summary || undefined}` (`bb-plugin-subagents/src/thread-context.tsx`),
  so the active count appears while expanded and hides when folded
- **Possible API:** add `collapsedSummary?: ReactNode` to
  `ExperimentalInfoSectionProps`, rendered beside the heading while folded

## Default-collapsed `experimental_InfoSection`

- **Status:** not filed
- **Tested on:** BB 0.52.0 / host SDK 0.6.321; Workstreams pins SDK 0.6.216
- **Use case:** keep low-frequency or noisy sections (such as Workstreams'
  `Workstreams debug` diagnostics in the Thread Context Card and Thread Info
  tab) collapsed until the user expands them, while still letting BB persist
  collapse state across threads and restarts
- **Limit:** `ExperimentalInfoSectionProps` accepts `label`, `count`,
  `accessory`, `trailing`, and `children`, with no `defaultCollapsed` or
  `defaultOpen` option; BB always starts every `experimental_InfoSection`
  open until the user folds it
- **Workaround:** `bb-plugin-workstreams` renders its own collapsible section
  button matching BB's `InfoSection` heading classes with `useState(false)`
  in `src/app/debug/ThreadContextDebug.tsx`, which starts collapsed on mount
  but does not integrate with BB's `threadContextCard.collapsedSections`
  persistence
- **Possible API:** add `defaultCollapsed?: boolean` (default `false`) to
  `ExperimentalInfoSectionProps`, used only when the user has not yet stored
  an explicit open/folded state for that section

## Conditional visibility and key-capture fields in `bb.settings.define`

- **Status:** not filed
- **Tested on:** BB 0.52 / host SDK 0.6.329; Quick Actions pins SDK 0.6.133
- **Use case:** Quick Actions lets the user pick a trigger mode (`hold-option`,
  `double-press`, or `corner`), and each mode has its own sub-settings (a
  recorded key/chord plus delay for `double-press`; corner, motion, and debug
  regions for `corner`)
- **Limit:** `bb.settings.define` renders every declared field unconditionally
  in one flat Configuration card (`PluginSettingDescriptor` has no `visibleIf`
  condition and no shortcut/key-recorder control type), so fields for inactive
  trigger modes crowd the card and a preset dropdown beside a custom string
  field duplicates the same setting
- **Workaround:** Quick Actions stores trigger settings in `bb.storage.kv`
  behind `triggerConfig` and `setTriggerConfig` RPCs, and a custom `Trigger`
  `settingsSection` (`bb-plugin-quick-actions/trigger-settings.tsx`) renders
  conditional rows and a live chord recorder; `bb plugin config quick-actions`
  cannot read or set them
- **Possible API:** an optional `visibleWhen?: Record<string, PluginSettingValue | PluginSettingValue[]>`
  predicate on `PluginSettingDescriptor` (and/or a `shortcut` field type) so
  mode-specific fields hide automatically while staying reachable through
  `bb plugin config`
