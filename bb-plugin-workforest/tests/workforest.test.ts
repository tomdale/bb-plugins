import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildOperation,
  createWorkforest,
  isProtectedChangeName,
  isWithin,
  parseEnvelope,
  resolveCheckout,
  runCommand,
} from "../workforest.js";
import { operationSchema, selector } from "../contracts.js";
import { detail } from "./fixtures.js";

describe("Workforest boundary", () => {
  it("parses successful envelopes and strips unknown data", () => {
    expect(
      parseEnvelope(
        '{"ok":true,"data":{"x":1,"extra":2}}',
        z.object({ x: z.number() }),
      ),
    ).toEqual({ x: 1 });
  });
  it("rejects failed, malformed, and incompatible responses", () => {
    expect(() => parseEnvelope("progress\n{}", z.object({}))).toThrow(
      "non-JSON",
    );
    expect(() =>
      parseEnvelope(
        '{"ok":false,"error":{"message":"not found"}}',
        z.object({}),
      ),
    ).toThrow("not found");
    expect(() =>
      parseEnvelope('{"ok":true,"data":{}}', z.object({ x: z.string() })),
    ).toThrow("Unsupported");
  });
  it.each([
    "--force",
    "../oops",
    "repo/../evil",
    "repo/name;rm",
    "repo/name\n",
    "repo/name/child",
  ])("rejects invalid selector %s", (value) => {
    expect(selector.safeParse(value).success).toBe(false);
  });
  it("accepts valid Workforest selectors containing # and protects default branch names case-insensitively", () => {
    expect(selector.safeParse("api/fix#123").success).toBe(true);
    expect(isProtectedChangeName("main")).toBe(true);
    expect(isProtectedChangeName("MASTER")).toBe(true);
    expect(isProtectedChangeName("fix#123")).toBe(false);
  });
  it("passes --dry-run to preview and never passes --force to delete", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "wf-argv-test-"));
    const logPath = join(binDir, "argv.log");
    const wfPath = join(binDir, "wf");
    await writeFile(
      wfPath,
      `#!${process.execPath}\n` +
        `const fs = require("node:fs");\n` +
        `const args = process.argv.slice(2);\n` +
        `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");\n` +
        `if (args.includes("--dry-run")) {\n` +
        `  process.stdout.write(JSON.stringify({ ok: true, data: { selector: args[1], path: "/work/app/fix", blocked: false, blockers: [], notes: [] } }));\n` +
        `} else {\n` +
        `  process.stdout.write("Run: cd /work/app\\n" + JSON.stringify({ ok: true, data: { action: "deleted", selector: args[1], path: "/work/app/fix" } }));\n` +
        `}\n`,
    );
    await chmod(wfPath, 0o755);
    const prevPath = process.env.PATH ?? "";
    process.env.PATH = `${binDir}:${prevPath}`;
    try {
      const wf = createWorkforest(new AbortController().signal);
      const preview = await wf.preview("app/fix");
      expect(preview.blocked).toBe(false);
      const deleted = await wf.delete("app/fix");
      expect(deleted.action).toBe("deleted");
      const { readFile } = await import("node:fs/promises");
      const calls = (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(calls).toEqual([
        ["delete", "app/fix", "--dry-run", "--json"],
        ["delete", "app/fix", "--json"],
      ]);
    } finally {
      process.env.PATH = prevPath;
      await rm(binDir, { recursive: true, force: true });
    }
  });
  it("creates argv without a shell and preserves configured branch policy", () => {
    expect(
      buildOperation({
        kind: "create",
        name: "fix-auth",
        sources: ["owner/web", "owner/api"],
      }),
    ).toEqual({ args: ["new", "fix-auth", "owner/web", "owner/api"] });
    expect(
      buildOperation({
        kind: "create",
        name: "fix-auth",
        sources: ["@app+api"],
      }).args,
    ).toContain("@app+api");
    expect(() =>
      buildOperation({
        kind: "create",
        name: "fix-auth",
        sources: ["@app", "owner/api"],
      }),
    ).toThrow("not both");
  });
  it("does not accept arbitrary paths, flags, shell input, or destructive commands", () => {
    for (const source of [
      "--force",
      "/tmp/repo",
      "owner/repo;touch /tmp/pwn",
      "$(whoami)",
    ]) {
      expect(
        operationSchema.safeParse({
          kind: "create",
          name: "test",
          sources: [source],
        }).success,
      ).toBe(false);
    }
    expect(
      operationSchema.safeParse({
        kind: "delete",
        selector: detail.selector,
        force: true,
      }).success,
    ).toBe(false);
    expect(
      operationSchema.safeParse({
        kind: "retry",
        selector: detail.selector,
        force: true,
      }).success,
    ).toBe(false);
  });
  it("resolves task cwd only from fresh Workforest metadata", () => {
    expect(
      buildOperation(
        {
          kind: "task",
          selector: detail.selector,
          repository: "app",
          name: "new-tests",
          setup: true,
        },
        detail,
      ),
    ).toEqual({
      args: ["task", "new", "new-tests", "--setup"],
      cwd: detail.path,
    });
    expect(() =>
      buildOperation(
        {
          kind: "task",
          selector: detail.selector,
          repository: "other",
          name: "tests",
          setup: false,
        },
        detail,
      ),
    ).toThrow("not part");
    const dirty = structuredClone(detail);
    dirty.repositories[0]!.dirty.total = 1;
    expect(() =>
      buildOperation(
        {
          kind: "task",
          selector: detail.selector,
          repository: "app",
          name: "tests",
          setup: false,
        },
        dirty,
      ),
    ).toThrow("Commit");
  });
  it("confines checkout paths to fresh Workforest metadata", () => {
    expect(resolveCheckout(detail, detail.tasks[0]!.path)).toBe(
      detail.tasks[0]!.path,
    );
    expect(() => resolveCheckout(detail, `${detail.path}/arbitrary`)).toThrow(
      "no longer part",
    );
  });
  it("matches path segments, not branch names or textual prefixes", () => {
    expect(isWithin("/work/app/_tasks/test", "/work/app")).toBe(true);
    expect(isWithin("/work/application", "/work/app")).toBe(false);
  });
  it("terminates bounded commands on timeout and cancellation", async () => {
    await expect(
      runCommand(["-e", "setInterval(()=>{},1000)"], {
        executable: process.execPath,
        signal: new AbortController().signal,
        timeoutMs: 50,
      }),
    ).rejects.toThrow("timed out");
    const controller = new AbortController();
    const run = runCommand(["-e", "setInterval(()=>{},1000)"], {
      executable: process.execPath,
      signal: controller.signal,
    });
    controller.abort();
    await expect(run).rejects.toThrow("cancelled");
  });
  it("bounds command output", async () => {
    await expect(
      runCommand(["-e", "process.stdout.write('x'.repeat(3*1024*1024))"], {
        executable: process.execPath,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("exceeded");
  });
});
