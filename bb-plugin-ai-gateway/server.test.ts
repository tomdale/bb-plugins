import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL, DEFAULT_TRANSCRIPTION_MODEL } from "./gateway.js";
import plugin from "./server.js";
import { aiGatewayServiceMethods } from "./service-contract.js";

const packageRoot = dirname(fileURLToPath(import.meta.url));

describe("ai-gateway plugin server", () => {
  const originalEnvKey = process.env.AI_GATEWAY_API_KEY;

  afterEach(() => {
    if (originalEnvKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = originalEnvKey;
  });

  it("uses only public SDK imports and dependencies", async () => {
    const scan = await experimental_scanPublicSdkOnly(packageRoot, {
      allow: [
        /^@get-bb\/plugin-sdk\/next$/,
        /^vitest(?:\/config)?$/,
        /^@testing-library\//,
        /^react(?:-dom)?$/,
        /^@radix-ui\/react-/,
        /^class-variance-authority$/,
        /^clsx$/,
        /^tailwind-merge$/,
        /^sonner$/,
        /^@\//,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  it("registers an AI service for thread titles, commit messages, and voice input", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      settings: { apiKey: "vck_setting_key" },
    });
    try {
      await plugin(bb);
      const services = harness.inspection.registrations.aiServiceRegistrations;
      expect(services).toHaveLength(1);
      const service = services[0]!;
      expect(service.id).toBe("ai-gateway");
      expect(service.displayName).toBe("Vercel AI Gateway");
      expect(typeof service.complete).toBe("function");
      expect(typeof service.transcribe).toBe("function");
      expect(typeof service.status).toBe("function");
      expect(await service.status?.()).toEqual({ ready: true });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("sanitizes corrupted stored config fields individually without discarding valid fields", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      settings: { apiKey: "vck_setting_key" },
    });
    try {
      await bb.storage.kv.set("config", {
        textModel: "openai/gpt-4.1-mini",
        transcriptionModel: "bad-model-without-slash",
        reasoningEffort: "invalid",
      });
      await plugin(bb);

      const config = await harness.behavior.callRpc("getConfig", {});
      expect(config).toEqual({
        textModel: "openai/gpt-4.1-mini",
        transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL,
        reasoningEffort: "none",
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("calls AI Gateway directly on the server when apiKey setting is set and applies RPC config updates", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "Short thread title" } }],
        }),
        { status: 200 },
      ),
    );

    const hostRpcSpy = vi.fn();
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      settings: { apiKey: "vck_setting_key" },
      experimental_callHostRpc: hostRpcSpy,
    });
    try {
      await plugin(bb);
      const service =
        harness.inspection.registrations.aiServiceRegistrations[0]!;
      const controller = new AbortController();

      const first = await service.complete!("Summarize prompt", {
        signal: controller.signal,
      });
      expect(first).toBe("Short thread title");
      expect(hostRpcSpy).not.toHaveBeenCalled();

      const firstBody = JSON.parse(
        String(fetchSpy.mock.calls[0]![1]?.body),
      ) as Record<string, unknown>;
      expect(firstBody.model).toBe(DEFAULT_MODEL);
      expect(firstBody.reasoning_effort).toBe("none");

      const updated = await harness.behavior.callRpc("setConfig", {
        textModel: "openai/gpt-6-luna",
        reasoningEffort: "default",
      });
      expect(updated).toEqual({
        textModel: "openai/gpt-6-luna",
        transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL,
        reasoningEffort: "default",
      });

      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "fix: tighten timeout" } }],
          }),
          { status: 200 },
        ),
      );

      const second = await service.complete!("Write commit message", {
        signal: controller.signal,
      });
      expect(second).toBe("fix: tighten timeout");
      const secondBody = JSON.parse(
        String(fetchSpy.mock.calls[1]![1]?.body),
      ) as Record<string, unknown>;
      expect(secondBody.model).toBe("openai/gpt-6-luna");
      expect("reasoning_effort" in secondBody).toBe(false);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("delegates status and complete to the primary host when no server key is configured", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
      },
      experimental_callHostRpc: async ({ method, hostId, input }) => {
        expect(hostId).toBe("host_primary");
        if (method === "status") {
          return { ready: true };
        }
        if (method === "complete") {
          expect(input).toMatchObject({
            model: DEFAULT_MODEL,
            prompt: "Name this thread",
            reasoningEffort: "none",
          });
          return {
            ok: true,
            model: DEFAULT_MODEL,
            text: "Host-resolved title",
            reasoning: null,
            finishReason: "stop",
            usage: { inputTokens: 10, outputTokens: 3, costUsd: null },
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
    });
    try {
      await plugin(bb);
      const service =
        harness.inspection.registrations.aiServiceRegistrations[0]!;
      expect(await service.status?.()).toEqual({ ready: true });

      const text = await service.complete!("Name this thread", {
        signal: new AbortController().signal,
      });
      expect(text).toBe("Host-resolved title");
      expect(harness.inspection.experimental_hostRpcCalls).toHaveLength(2);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("reports not ready and throws when neither a server key nor a primary host exists", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: null }),
        },
      },
    });
    try {
      await plugin(bb);
      const service =
        harness.inspection.registrations.aiServiceRegistrations[0]!;
      const status = await service.status?.();
      expect(status?.ready).toBe(false);
      await expect(
        service.complete!("Name this thread", {
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow("Add an API key");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("throws when the host completion returns ok: false", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
      },
      experimental_callHostRpc: async () => ({
        ok: false,
        message: "Vercel AI Gateway returned HTTP 429: Rate limit exceeded",
      }),
    });
    try {
      await plugin(bb);
      const service =
        harness.inspection.registrations.aiServiceRegistrations[0]!;
      await expect(
        service.complete!("Name this thread", {
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow("HTTP 429: Rate limit exceeded");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("rejects invalid model IDs in setConfig RPC", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      settings: { apiKey: "vck_setting_key" },
    });
    try {
      await plugin(bb);
      await expect(
        harness.behavior.callRpc("setConfig", {
          textModel: "not-a-gateway-id",
        }),
      ).rejects.toThrow();
      await expect(
        harness.behavior.callRpc("setConfig", {
          transcriptionModel: "whisper-1",
        }),
      ).rejects.toThrow();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("transcribes directly on the server when apiKey setting is set and applies live transcriptionModel updates", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ text: "Hello voice" }), { status: 200 }),
      );
    const hostRpcSpy = vi.fn();
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      settings: { apiKey: "vck_setting_key" },
      experimental_callHostRpc: hostRpcSpy,
    });
    try {
      await plugin(bb);
      const service =
        harness.inspection.registrations.aiServiceRegistrations[0]!;
      const file = new File([new Uint8Array([1, 2, 3, 4])], "clip.webm", {
        type: "audio/webm;codecs=opus",
      });

      const first = await service.transcribe!(file, {
        signal: new AbortController().signal,
        hint: "Workstreams",
      });
      expect(first).toBe("Hello voice");
      expect(hostRpcSpy).not.toHaveBeenCalled();
      expect(fetchSpy.mock.calls[0]![1]?.headers).toMatchObject({
        "ai-model-id": DEFAULT_TRANSCRIPTION_MODEL,
      });

      await harness.behavior.callRpc("setConfig", {
        transcriptionModel: "openai/gpt-4o-transcribe",
      });
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ text: "Updated model transcript" }), {
          status: 200,
        }),
      );

      const second = await service.transcribe!(file, {
        signal: new AbortController().signal,
        hint: null,
      });
      expect(second).toBe("Updated model transcript");
      expect(fetchSpy.mock.calls[1]![1]?.headers).toMatchObject({
        "ai-model-id": "openai/gpt-4o-transcribe",
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("delegates voice transcription to the primary host when no server key is configured", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
      },
      experimental_callHostRpc: async ({ method, hostId, input }) => {
        expect(hostId).toBe("host_primary");
        expect(method).toBe("transcribe");
        expect(input).toMatchObject({
          model: DEFAULT_TRANSCRIPTION_MODEL,
          audioBase64: Buffer.from([9, 8, 7]).toString("base64"),
          mediaType: "audio/mp4",
          hint: "bb-plugins",
        });
        return { ok: true, text: "Host voice transcript" };
      },
    });
    try {
      await plugin(bb);
      const service =
        harness.inspection.registrations.aiServiceRegistrations[0]!;
      const file = new File([new Uint8Array([9, 8, 7])], "memo.m4a", {
        type: "",
      });

      const text = await service.transcribe!(file, {
        signal: new AbortController().signal,
        hint: "bb-plugins",
      });
      expect(text).toBe("Host voice transcript");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("loads and caches compatible models via host RPC when no server key is set", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    let hostCalls = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
      },
      experimental_callHostRpc: async ({ method }) => {
        expect(method).toBe("listModels");
        hostCalls += 1;
        return {
          ok: true,
          text: [
            {
              id: "anthropic/claude-haiku-4.5",
              name: "Claude Haiku 4.5",
              owner: "anthropic",
            },
          ],
          transcription: [
            {
              id: "openai/gpt-4o-mini-transcribe",
              name: "GPT-4o mini Transcribe",
              owner: "openai",
            },
          ],
        };
      },
    });
    try {
      await plugin(bb);
      const textModels = await harness.behavior.callRpc("listModels", {
        task: "text",
      });
      expect(textModels).toEqual({
        models: [
          {
            id: "anthropic/claude-haiku-4.5",
            name: "Claude Haiku 4.5",
            owner: "anthropic",
          },
        ],
      });
      const transcriptionModels = await harness.behavior.callRpc("listModels", {
        task: "transcription",
      });
      expect(transcriptionModels).toEqual({
        models: [
          {
            id: "openai/gpt-4o-mini-transcribe",
            name: "GPT-4o mini Transcribe",
            owner: "openai",
          },
        ],
      });
      expect(hostCalls).toBe(1);

      await harness.behavior.callRpc("listModels", {
        task: "text",
        refresh: true,
      });
      expect(hostCalls).toBe(2);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("rejects empty audio files before calling the gateway", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      settings: { apiKey: "vck_setting_key" },
    });
    try {
      await plugin(bb);
      const service =
        harness.inspection.registrations.aiServiceRegistrations[0]!;
      const emptyFile = new File([], "empty.wav", { type: "audio/wav" });
      await expect(
        service.transcribe!(emptyFile, {
          signal: new AbortController().signal,
          hint: null,
        }),
      ).rejects.toThrow("must not be empty");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("reports ordered credential discovery and marks the highest-precedence found source active", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      settings: { apiKey: "vck_override_secret" },
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
      },
      experimental_callHostRpc: async ({ method }) => {
        expect(method).toBe("inspectCredentials");
        return {
          piAuth: {
            location: "~/.pi/agent/auth.json",
            state: "found",
            found: true,
            summary: "Found",
            detail: null,
          },
          envKey: {
            location: "Primary machine environment",
            state: "missing",
            found: false,
            summary: "Not set",
            detail: null,
          },
        };
      },
    });
    try {
      await plugin(bb);
      const report = await harness.behavior.callRpc("inspectCredentials", {});
      expect(report).toEqual({
        ready: true,
        activeSourceId: "plugin-override",
        checks: [
          {
            id: "plugin-override",
            label: "API key override",
            location: "Plugin settings",
            state: "found",
            found: true,
            active: true,
            summary: "Found",
            detail: null,
          },
          {
            id: "server-env",
            label: "Server AI_GATEWAY_API_KEY",
            location: "BB server process environment",
            state: "missing",
            found: false,
            active: false,
            summary: "Not set",
            detail: null,
          },
          {
            id: "host-pi-auth",
            label: "Pi auth file",
            location: "~/.pi/agent/auth.json",
            state: "found",
            found: true,
            active: false,
            summary: "Found",
            detail: null,
          },
          {
            id: "host-env",
            label: "Host AI_GATEWAY_API_KEY",
            location: "Primary machine environment",
            state: "missing",
            found: false,
            active: false,
            summary: "Not set",
            detail: null,
          },
        ],
      });
      expect(JSON.stringify(report)).not.toContain("vck_override_secret");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("surfaces host errors in inspectCredentials without failing the RPC", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
      },
      experimental_callHostRpc: async () => {
        throw new Error("Host daemon disconnected");
      },
    });
    try {
      await plugin(bb);
      const report = await harness.behavior.callRpc("inspectCredentials", {});
      expect(report).toMatchObject({
        ready: false,
        activeSourceId: null,
      });
      expect(
        (report as { checks: Array<{ id: string; state: string; summary: string; detail: string | null }> }).checks.filter(
          (c) => c.id === "host-pi-auth" || c.id === "host-env",
        ),
      ).toEqual([
        expect.objectContaining({
          id: "host-pi-auth",
          state: "error",
          summary: "Unreachable",
          detail: "Host daemon disconnected",
        }),
        expect.objectContaining({
          id: "host-env",
          state: "error",
          summary: "Unreachable",
          detail: "Host daemon disconnected",
        }),
      ]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("exposes discoverable ai-gateway.v1 RPC service methods for other plugins", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const audioBase64 = Buffer.from("mp3-data").toString("base64");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: { content: '{"category":"bug"}' },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 18, completion_tokens: 5, cost: 0.00004 },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ text: "hello transcript" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ audio: audioBase64 }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [0.25, 0.75] }],
            usage: { prompt_tokens: 3, cost: 0.000001 },
          }),
          { status: 200 },
        ),
      );

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      settings: { apiKey: "vck_shared_service_secret" },
      sdk: {
        system: {
          config: async () => ({ primaryHostId: null }),
        },
      },
    });
    try {
      await plugin(bb);

      const status = await harness.behavior.callRpc(
        aiGatewayServiceMethods.status,
        {},
      );
      expect(status).toMatchObject({
        ready: true,
        activeSourceId: "plugin-override",
        activeSourceLabel: "API key override",
        defaults: {
          textModel: DEFAULT_MODEL,
          transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL,
          reasoningEffort: "none",
        },
      });
      expect(JSON.stringify(status)).not.toContain("vck_shared_service_secret");

      const completion = await harness.behavior.callRpc(
        aiGatewayServiceMethods.complete,
        {
          prompt: "Classify this",
          outputSchema: {
            type: "object",
            properties: { category: { type: "string" } },
            required: ["category"],
            additionalProperties: false,
          },
          schemaName: "classification",
        },
      );
      expect(completion).toEqual({
        model: DEFAULT_MODEL,
        text: '{"category":"bug"}',
        reasoning: null,
        finishReason: "stop",
        usage: { inputTokens: 18, outputTokens: 5, costUsd: 0.00004 },
      });

      const transcript = await harness.behavior.callRpc(
        aiGatewayServiceMethods.transcribe,
        {
          audioBase64: "UklGRg==",
          mediaType: "audio/wav",
        },
      );
      expect(transcript).toEqual({
        model: DEFAULT_TRANSCRIPTION_MODEL,
        text: "hello transcript",
      });

      const speech = await harness.behavior.callRpc(
        aiGatewayServiceMethods.speech,
        {
          text: "Hello from shared service",
          voice: "coral",
        },
      );
      expect(speech).toEqual({
        model: "openai/gpt-4o-mini-tts",
        mediaType: "audio/mpeg",
        audioBase64,
      });

      const embedding = await harness.behavior.callRpc(
        aiGatewayServiceMethods.embed,
        {
          model: "openai/text-embedding-3-small",
          inputs: ["shared gateway"],
        },
      );
      expect(embedding).toEqual({
        model: "openai/text-embedding-3-small",
        vectors: [[0.25, 0.75]],
        usage: { inputTokens: 3, costUsd: 0.000001 },
      });

      await expect(
        harness.behavior.callRpc(aiGatewayServiceMethods.complete, {}),
      ).rejects.toThrow("Provide either prompt or messages.");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("refuses ai-gateway.v1 calls cleanly when no API key is configured", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: null }),
        },
      },
    });
    try {
      await plugin(bb);
      await expect(
        harness.behavior.callRpc(aiGatewayServiceMethods.complete, {
          prompt: "hello",
        }),
      ).rejects.toThrow("Add an API key");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("registers the bb ai-gateway CLI with status, models, and live connection test commands", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              {
                id: "anthropic/claude-haiku-5.5",
                name: "Claude Haiku 5.5",
                owned_by: "anthropic",
                type: "language",
              },
              {
                id: "openai/gpt-6-luna",
                name: "GPT-6 Luna",
                owned_by: "openai",
                type: "language",
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              { message: { content: "ok" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 9, completion_tokens: 1, cost: 0.00001 },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ balance: "25.00", total_used: "1.25" }),
          { status: 200 },
        ),
      );

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      settings: { apiKey: "vck_cli_secret" },
      sdk: {
        system: {
          config: async () => ({ primaryHostId: null }),
        },
      },
    });
    try {
      await plugin(bb);
      const cli = harness.inspection.registrations.cli!;
      expect(cli.name).toBe("ai-gateway");

      const statusRes = await harness.behavior.runCli(["status", "--json"]);
      expect(statusRes.exitCode).toBe(0);
      const statusJson = JSON.parse(statusRes.stdout);
      expect(statusJson).toMatchObject({
        ok: true,
        ready: true,
        activeSourceId: "plugin-override",
        activeSourceLabel: "API key override",
      });
      expect(statusRes.stdout).not.toContain("vck_cli_secret");

      const statusText = await harness.behavior.runCli(["status"]);
      expect(statusText.exitCode).toBe(0);
      expect(statusText.stdout).toContain("Status: Ready");
      expect(statusText.stdout).toContain("API key override");

      const recommendedRes = await harness.behavior.runCli([
        "models",
        "--recommended",
        "--task",
        "transcription",
      ]);
      expect(recommendedRes.exitCode).toBe(0);
      expect(recommendedRes.stdout).toContain(`* ${DEFAULT_TRANSCRIPTION_MODEL}`);

      const modelsJsonRes = await harness.behavior.runCli([
        "models",
        "--query",
        "luna",
        "--json",
      ]);
      expect(modelsJsonRes.exitCode).toBe(0);
      expect(JSON.parse(modelsJsonRes.stdout)).toMatchObject({
        ok: true,
        task: "text",
        models: [
          {
            id: "openai/gpt-6-luna",
            name: "GPT-6 Luna",
            selected: false,
          },
        ],
      });

      const testRes = await harness.behavior.runCli(["test", "--json"]);
      expect(testRes.exitCode).toBe(0);
      expect(JSON.parse(testRes.stdout)).toMatchObject({
        ok: true,
        sourceId: "plugin-override",
        model: DEFAULT_MODEL,
        reply: "ok",
        usage: { inputTokens: 9, outputTokens: 1, costUsd: 0.00001 },
        credits: { balanceUsd: 25, totalUsedUsd: 1.25 },
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("returns a structured missing_api_key error from bb ai-gateway test when unconfigured", async () => {
    delete process.env.AI_GATEWAY_API_KEY;
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: null }),
        },
      },
    });
    try {
      await plugin(bb);
      const res = await harness.behavior.runCli(["test", "--json"]);
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: false,
        error: {
          code: "missing_api_key",
        },
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
