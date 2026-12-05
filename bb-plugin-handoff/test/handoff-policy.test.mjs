import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import matter from "gray-matter";

const skillUrl = new URL("../skills/handoff/SKILL.md", import.meta.url);
const skill = await readFile(skillUrl, "utf8");
const skillDirName = path.basename(path.dirname(fileURLToPath(skillUrl)));

/** Section text with wrapping collapsed, so assertions read as whole sentences. */
const flat = (text) => text.replace(/\s+/g, " ").trim();
const section = (from, to) =>
  flat(
    skill
      .split(`## ${from}\n`)[1]
      ?.split(to ? `## ${to}\n` : undefined)[0] ?? "",
  );

const role = flat(
  skill
    .split("# Hand off work between threads\n")[1]
    ?.split("## 1. Scope and classify the handoff\n")[0] ?? "",
);
const scope = section("1. Scope and classify the handoff", "2. Spawn the successor");
const spawn = section("2. Spawn the successor", "3. Finish this thread's part");
const finish = section("3. Finish this thread's part", "4. Run from the successor thread");
const successor = section("4. Run from the successor thread");
assert.ok(role, "role section exists");
assert.ok(scope, "scope section exists");
assert.ok(spawn, "spawn section exists");
assert.ok(finish, "finish section exists");
assert.ok(successor, "successor section exists");

const takeoverMarker = "Takeover, where the successor owns the work this thread was chartered to do:";
const delegation = flat(finish.split(takeoverMarker)[0]);
const takeover = flat(finish.split(takeoverMarker)[1] ?? "");
assert.ok(takeover, "takeover section exists");

test("frontmatter parses as valid YAML with required skill fields", () => {
  assert.match(skill, /^---\r?\n/u, "frontmatter must start with a plain --- delimiter");
  const { data } = matter(skill);
  assert.equal(typeof data.name, "string", "frontmatter name must be a string");
  assert.equal(data.name.trim(), skillDirName, "frontmatter name must match skill directory");
  assert.match(
    data.name.trim(),
    /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u,
    "frontmatter name must use lowercase letters, digits, and single hyphens",
  );
  assert.equal(typeof data.description, "string", "frontmatter description must be a string");
  const description = data.description.trim();
  assert.ok(description.length > 0, "frontmatter description must be non-empty");
  assert.ok(description.length <= 1024, `frontmatter description exceeds 1024 chars (${description.length})`);
});

test("classification separates a primary-task takeover from tangential delegation", () => {
  assert.match(scope, /A takeover moves the work this thread was chartered to do/);
  assert.match(scope, /a delegation moves tangential work while this thread keeps its primary task/);
  assert.match(scope, /Ask the user when the split does not settle it/);
});

test("the description triggers on the handoff tokens", () => {
  const description = flat(String(matter(skill).data.description ?? ""));
  assert.match(description, /Use when a message contains `\$handoff` or `\/handoff`/);
  assert.match(description, /when asked to hand off/);
});

test("a two-item instruction moves only the item the handoff phrase introduces", () => {
  assert.match(scope, /List its work items and give each an owner: the successor, or this thread/);
  assert.match(scope, /The phrase that hands work off .* owns the item it introduces: everything after the phrase, up to the next instruction or the end of the message/);
  assert.match(scope, /"This task" and "the task below" name that introduced item, not the rest of the message/);
  assert.match(scope, /Sequencing words around the phrase name the items that stay: "before beginning", "first … then", "while I …", "after that"/);
  assert.match(scope, /Work the message asks for anywhere else stays here/);
});

test("an ambiguous split goes to the user before anything is spawned", () => {
  assert.match(scope, /Ask the user which items move when the phrase introduces no item/);
  assert.match(scope, /message draws no clear boundary between the item it introduces and work that stays/);
  assert.match(scope, /State the split in one line before spawning/);
});

test("the successor prompt carries the marker phrase and the work that stays", () => {
  assert.match(spawn, /the user's handoff instruction verbatim, keeping the phrase that marks the moving item/);
  assert.match(spawn, /decisions already made with their reasons, dismissed or out-of-scope items, and explicit user corrections/);
  assert.match(spawn, /inherited versus in-scope findings when continuing a review or multi-PR session/);
  assert.match(spawn, /the items that stay here, so the successor leaves them alone/);
  assert.match(spawn, /a takeover successor owns the work this thread was chartered to do and its publish/);
});

test("model selection allows escalating from fast triage threads when handing off high-authority work", () => {
  assert.match(spawn, /Match this thread's model by default/);
  assert.match(spawn, /fast or lightweight triage thread hands off merge, publish, or deep review authority/);
});

test("spawned successors run in the background and leave the active thread selected", () => {
  assert.match(spawn, /visible top-level thread in the background/);
  assert.match(spawn, /omit `--visibility`, `--parent-self`, `--parent-thread`, and `--lifecycle-owner-thread`/);
  assert.match(spawn, /Leave the user's currently selected thread active by linking the successor as `@thread:<id>` in your reply/);
  assert.match(spawn, /run `bb thread open <id>` only if the user asks to switch to it/);
  assert.doesNotMatch(spawn, /`bb thread open <id>` brings it up/);
});

test("takeover cleanup forbids deleting the running thread's own workspace directory", () => {
  assert.match(takeover, /Never delete this thread's own workspace directory while this thread still needs to run turns there/);
});

test("tangential delegation keeps the source open and proposes resuming primary work", () => {
  assert.match(delegation, /leave this thread open/);
  assert.match(delegation, /primary task stays here/);
  assert.match(delegation, /propose resuming it with the next concrete step/);
});

test("takeover remaining work covers the split and work the instruction never named", () => {
  assert.match(takeover, /the split's items that stay here and any planned work the instruction never named/);
  assert.match(takeover, /If none remain, make this thread's share durable, then archive it/);
  assert.match(takeover, /For a takeover with no remaining major work, finish these steps before archiving/);
  assert.match(takeover, /Run `bb thread archive --self`/);
});

test("remaining or unclear major work keeps the source open until ownership is resolved", () => {
  assert.match(takeover, /If any remain or their ownership is unclear, leave this thread open and ask the user/);
  assert.match(takeover, /Archive only when all major work has an owner and this thread has none/);
});

test("role selection separates running as the successor from spawning a successor", () => {
  assert.match(role, /Predecessor thread.*follow sections 1 through 3/);
  assert.match(role, /Successor thread.*Continue from @thread:<id>.*Follow section 4/);
  assert.match(role, /do not spawn another thread and do not run `bb thread archive --self`/);
  assert.match(role, /ask the user before spawning or archiving anything/);
});

test("successor mode inspects predecessor metadata, transcript, and thread storage", () => {
  assert.match(successor, /bb thread show <predecessor-id> --json/);
  assert.match(successor, /bb thread log <predecessor-id> --all/);
  assert.match(successor, /dirname "\$BB_THREAD_STORAGE".*<predecessor-id>/);
  assert.match(successor, /thread\.status.*thread\.archivedAt.*thread\.activeBackgroundAgentCount.*thread\.queuedMessageCount/);
});

test("successor mode transfers needed thread storage and safeguards separate workspaces", () => {
  assert.match(successor, /when archiving the predecessor, move any working files.*into `\$BB_THREAD_STORAGE`/);
  assert.match(successor, /update any hardcoded paths inside them that reference `<predecessor-id>`/);
  assert.match(successor, /When leaving the predecessor open, copy what this thread needs into `\$BB_THREAD_STORAGE` and leave the predecessor's files untouched/);
  assert.match(successor, /Shared environment.*leave the workspace, branch, uncommitted edits, and untracked files in place/);
  assert.match(successor, /Separate environment.*bb git status <predecessor-env-id>/);
  assert.match(successor, /Ask the user before deleting a worktree or branch that holds unmerged commits/);
});

test("successor mode archives the predecessor on clean takeover and leaves it open otherwise", () => {
  assert.match(successor, /Delegation:.*leave `@thread:<predecessor-id>` open/);
  assert.match(successor, /live activity \(`thread\.status` is `starting`, `active`, or `stopping`; `activeBackgroundAgentCount > 0`; or `queuedMessageCount > 0`\)/);
  assert.match(successor, /If major work belongs to the predecessor, ownership of a major task is unclear, or the predecessor has live activity, leave `@thread:<predecessor-id>` open and ask the user/);
  assert.match(successor, /bb thread archive <predecessor-id>/);
});
