import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, describe, expect, it, vi } from "vitest";
import hostEntry from "./host.js";

describe("host entry", () => {
  const originalPiDir = process.env.PI_CODING_AGENT_DIR;
  const originalEnvKey = process.env.AI_GATEWAY_API_KEY;
  let tempDir: string | null = null;

  afterEach(async () => {
    if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalPiDir;
    if (originalEnvKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = originalEnvKey;
    if (tempDir !== null) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("reports not ready when no Pi auth file or env key exists", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "bb-ai-gateway-host-"));
    process.env.PI_CODING_AGENT_DIR = tempDir;
    delete process.env.AI_GATEWAY_API_KEY;

    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const status = await harness.experimental_call("status", {});
      expect(status.ready).toBe(false);
      if (!status.ready) {
        expect(status.message).toContain("No Vercel AI Gateway API key found");
      }

      const completion = await harness.experimental_call("complete", {
        model: "google/gemini-2.5-flash-lite",
        prompt: "Name this thread",
        reasoningEffort: "default",
        timeoutMs: 5_000,
      });
      expect(completion.ok).toBe(false);
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("reports ready and completes using Pi auth.json without exposing the key", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "bb-ai-gateway-host-"));
    process.env.PI_CODING_AGENT_DIR = tempDir;
    delete process.env.AI_GATEWAY_API_KEY;
    await writeFile(
      join(tempDir, "auth.json"),
      JSON.stringify({
        "vercel-ai-gateway": { type: "api_key", key: "vck_host_secret" },
      }),
      "utf8",
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "Configure AI Gateway service" } }],
        }),
        { status: 200 },
      ),
    );

    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      expect(await harness.experimental_call("status", {})).toEqual({
        ready: true,
      });

      const completion = await harness.experimental_call("complete", {
        model: "google/gemini-2.5-flash-lite",
        prompt: "Name this thread",
        reasoningEffort: "none",
        timeoutMs: 5_000,
      });
      expect(completion).toEqual({
        ok: true,
        model: "google/gemini-2.5-flash-lite",
        text: "Configure AI Gateway service",
        reasoning: null,
        finishReason: null,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          costUsd: null,
        },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("redacts the host API key when an upstream error echoes it", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "bb-ai-gateway-host-"));
    process.env.PI_CODING_AGENT_DIR = tempDir;
    process.env.AI_GATEWAY_API_KEY = "vck_leaked_key";

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { message: "Unauthorized token vck_leaked_key" },
        }),
        { status: 401 },
      ),
    );

    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const completion = await harness.experimental_call("complete", {
        model: "google/gemini-2.5-flash-lite",
        prompt: "Name this thread",
        reasoningEffort: "default",
        timeoutMs: 5_000,
      });
      expect(completion.ok).toBe(false);
      if (!completion.ok) {
        expect(completion.message).not.toContain("vck_leaked_key");
        expect(completion.message).toContain("[redacted]");
      }
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("transcribes audio using the host key and redacts errors", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "bb-ai-gateway-host-"));
    process.env.PI_CODING_AGENT_DIR = tempDir;
    process.env.AI_GATEWAY_API_KEY = "vck_host_voice_secret";

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ text: "Spoken from host" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: "Denied vck_host_voice_secret" },
          }),
          { status: 401 },
        ),
      );

    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const okResult = await harness.experimental_call("transcribe", {
        model: "openai/gpt-4o-mini-transcribe",
        audioBase64: "UklGRg==",
        mediaType: "audio/wav",
        hint: "BB",
        timeoutMs: 10_000,
      });
      expect(okResult).toEqual({ ok: true, text: "Spoken from host" });

      const errResult = await harness.experimental_call("transcribe", {
        model: "openai/gpt-4o-mini-transcribe",
        audioBase64: "UklGRg==",
        mediaType: "audio/wav",
        hint: null,
        timeoutMs: 10_000,
      });
      expect(errResult.ok).toBe(false);
      if (!errResult.ok) {
        expect(errResult.message).not.toContain("vck_host_voice_secret");
        expect(errResult.message).toContain("[redacted]");
      }
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("lists compatible models via the host key", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "bb-ai-gateway-host-"));
    process.env.PI_CODING_AGENT_DIR = tempDir;
    process.env.AI_GATEWAY_API_KEY = "vck_host_catalog_key";

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            {
              id: "google/gemini-2.5-flash-lite",
              name: "Gemini 2.5 Flash Lite",
              owned_by: "google",
              type: "language",
            },
            {
              id: "openai/gpt-4o-mini-transcribe",
              name: "GPT-4o mini Transcribe",
              owned_by: "openai",
              type: "transcription",
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const result = await harness.experimental_call("listModels", {
        timeoutMs: 5_000,
      });
      expect(result).toEqual({
        ok: true,
        text: [
          {
            id: "google/gemini-2.5-flash-lite",
            name: "Gemini 2.5 Flash Lite",
            owner: "google",
          },
        ],
        transcription: [
          {
            id: "openai/gpt-4o-mini-transcribe",
            name: "GPT-4o mini Transcribe",
            owner: "openai",
          },
        ],
      });
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("inspects host credentials without exposing the key", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "bb-ai-gateway-host-"));
    process.env.PI_CODING_AGENT_DIR = tempDir;
    delete process.env.AI_GATEWAY_API_KEY;
    await writeFile(
      join(tempDir, "auth.json"),
      JSON.stringify({
        "vercel-ai-gateway": { type: "api_key", key: "vck_secret_host_key" },
      }),
      "utf8",
    );

    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const report = await harness.experimental_call("inspectCredentials", {});
      expect(report.piAuth).toMatchObject({
        state: "found",
        found: true,
        summary: "Found",
      });
      expect(report.envKey).toMatchObject({
        state: "missing",
        found: false,
        summary: "Not set",
      });
      expect(JSON.stringify(report)).not.toContain("vck_secret_host_key");
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("synthesizes speech, embeds vectors, and reads credits using the host key", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "bb-ai-gateway-host-"));
    process.env.PI_CODING_AGENT_DIR = tempDir;
    process.env.AI_GATEWAY_API_KEY = "vck_host_service_secret";

    const audioBase64 = Buffer.from("host-audio").toString("base64");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ audio: audioBase64 }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [0.5, -0.5] }],
            usage: { prompt_tokens: 4 },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ balance: "19.50", total_used: "0.50" }),
          { status: 200 },
        ),
      );

    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const speech = await harness.experimental_call("speech", {
        model: "openai/gpt-4o-mini-tts",
        text: "Hello host",
        outputFormat: "mp3",
        timeoutMs: 5_000,
      });
      expect(speech).toEqual({
        ok: true,
        model: "openai/gpt-4o-mini-tts",
        mediaType: "audio/mpeg",
        audioBase64,
      });

      const embed = await harness.experimental_call("embed", {
        model: "openai/text-embedding-3-small",
        inputs: ["hello"],
        timeoutMs: 5_000,
      });
      expect(embed).toEqual({
        ok: true,
        model: "openai/text-embedding-3-small",
        vectors: [[0.5, -0.5]],
        usage: { inputTokens: 4, costUsd: null },
      });

      const credits = await harness.experimental_call("credits", {
        timeoutMs: 5_000,
      });
      expect(credits).toEqual({
        ok: true,
        credits: { balanceUsd: 19.5, totalUsedUsd: 0.5 },
      });
    } finally {
      await harness.experimental_dispose();
    }
  });
});
