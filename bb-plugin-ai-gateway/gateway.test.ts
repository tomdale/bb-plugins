import { describe, expect, it, vi } from "vitest";
import { gatewayModelIdSchema } from "./contract.js";
import {
  AI_GATEWAY_CHAT_URL,
  AI_GATEWAY_CREDITS_URL,
  AI_GATEWAY_EMBEDDINGS_URL,
  AI_GATEWAY_MODELS_URL,
  AI_GATEWAY_SPEECH_URL,
  AI_GATEWAY_TRANSCRIPTION_URL,
  completeWithGateway,
  embedWithGateway,
  extractCompletionText,
  extractGatewayError,
  extractTranscriptionText,
  fetchGatewayCredits,
  fetchGatewayModelCatalog,
  formatDisplayPath,
  inspectHostGatewayCredentials,
  normalizeAudioMediaType,
  requestGatewayCompletion,
  resolveHostGatewayKey,
  resolvePiAuthPath,
  sanitizeErrorMessage,
  synthesizeSpeechWithGateway,
  transcribeWithGateway,
} from "./gateway.js";
import {
  extractCompatibleCatalog,
  filterModelsByQuery,
  sanitizeStoredModelConfig,
} from "./models.js";

describe("gatewayModelIdSchema", () => {
  it("accepts provider/model IDs and trims whitespace", () => {
    expect(gatewayModelIdSchema.parse(" google/gemini-2.5-flash-lite ")).toBe(
      "google/gemini-2.5-flash-lite",
    );
    expect(gatewayModelIdSchema.parse("anthropic/claude-haiku-4.5")).toBe(
      "anthropic/claude-haiku-4.5",
    );
    expect(gatewayModelIdSchema.parse("openai/gpt-4.1-nano:free")).toBe(
      "openai/gpt-4.1-nano:free",
    );
  });

  it("rejects empty or non-namespaced model IDs", () => {
    expect(gatewayModelIdSchema.safeParse("").success).toBe(false);
    expect(gatewayModelIdSchema.safeParse("   ").success).toBe(false);
    expect(gatewayModelIdSchema.safeParse("gpt-4.1-nano").success).toBe(false);
    expect(gatewayModelIdSchema.safeParse("/model").success).toBe(false);
    expect(gatewayModelIdSchema.safeParse("provider/").success).toBe(false);
    expect(gatewayModelIdSchema.safeParse("provider/model with spaces").success).toBe(
      false,
    );
  });
});

describe("sanitizeErrorMessage and extractGatewayError", () => {
  it("redacts API keys, bearer tokens, and control characters", () => {
    const key = "vck_secret_token_12345";
    const result = sanitizeErrorMessage(
      `Upstream failed for ${key} with\n\tBearer tok_abc_999`,
      key,
    );
    expect(result).toBe("Upstream failed for [redacted] with Bearer [redacted]");
    expect(result).not.toContain(key);
    expect(result).not.toContain("tok_abc_999");
  });

  it("extracts nested error.message and string error fields", () => {
    expect(
      extractGatewayError(
        JSON.stringify({ error: { message: "Rate limit exceeded for key_123" } }),
        "key_123",
      ),
    ).toBe("Rate limit exceeded for [redacted]");
    expect(
      extractGatewayError(JSON.stringify({ error: "Invalid model" }), "key_123"),
    ).toBe("Invalid model");
    expect(extractGatewayError("not json", "key_123")).toBeUndefined();
  });
});

describe("extractCompletionText", () => {
  it("extracts string content and trims surrounding whitespace", () => {
    expect(
      extractCompletionText({
        choices: [{ message: { content: "  Fix build script  \n" } }],
      }),
    ).toBe("Fix build script");
  });

  it("extracts concatenated text parts when content is an array", () => {
    expect(
      extractCompletionText({
        choices: [
          {
            message: {
              content: [
                { type: "reasoning", text: "ignored" },
                { type: "text", text: "Add " },
                { type: "text", text: "AI Gateway plugin" },
              ],
            },
          },
        ],
      }),
    ).toBe("Add AI Gateway plugin");
  });

  it("throws when content is empty or missing", () => {
    expect(() =>
      extractCompletionText({ choices: [{ message: { content: "   " } }] }),
    ).toThrow("empty completion");
    expect(() => extractCompletionText({ choices: [] })).toThrow(
      "unexpected response shape",
    );
  });
});

describe("completeWithGateway", () => {
  it("posts to AI Gateway Chat Completions and omits reasoning_effort on default", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "Add AI Gateway service" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const text = await completeWithGateway({
      apiKey: "vck_test_key",
      model: "google/gemini-2.5-flash-lite",
      prompt: "Write a short thread title.",
      reasoningEffort: "default",
      fetchImpl: fetchMock,
    });

    expect(text).toBe("Add AI Gateway service");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(AI_GATEWAY_CHAT_URL);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      authorization: "Bearer vck_test_key",
      "content-type": "application/json",
    });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      model: "google/gemini-2.5-flash-lite",
      messages: [{ role: "user", content: "Write a short thread title." }],
      max_tokens: 512,
    });
    expect("reasoning_effort" in body).toBe(false);
  });

  it("sends reasoning_effort when explicitly configured", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "feat: add gateway service" } }],
        }),
        { status: 200 },
      ),
    );

    await completeWithGateway({
      apiKey: "vck_test_key",
      model: "openai/gpt-4.1-nano",
      prompt: "Write a commit message.",
      reasoningEffort: "none",
      fetchImpl: fetchMock,
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(body.reasoning_effort).toBe("none");
  });

  it("redacts API keys from HTTP error responses", async () => {
    const secret = "vck_super_secret";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { message: `Invalid key ${secret}` },
        }),
        { status: 401 },
      ),
    );

    await expect(
      completeWithGateway({
        apiKey: secret,
        model: "google/gemini-2.5-flash-lite",
        prompt: "Title this.",
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow("Vercel AI Gateway returned HTTP 401: Invalid key [redacted]");
  });

  it("rejects oversized responses before parsing", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("x".repeat(600 * 1024), {
        status: 200,
        headers: { "content-length": String(600 * 1024) },
      }),
    );

    await expect(
      completeWithGateway({
        apiKey: "vck_test_key",
        model: "google/gemini-2.5-flash-lite",
        prompt: "Title this.",
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow("exceeded the size limit");
  });

  it("propagates caller abort reasons", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const reason = new Error("Timed out after 8000ms");
      controller.abort(reason);
      throw init?.signal?.reason ?? reason;
    });

    await expect(
      completeWithGateway({
        apiKey: "vck_test_key",
        model: "google/gemini-2.5-flash-lite",
        prompt: "Title this.",
        signal: controller.signal,
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow("Timed out after 8000ms");
  });
});

describe("resolveHostGatewayKey", () => {
  it("prefers Pi's stored vercel-ai-gateway key over AI_GATEWAY_API_KEY", async () => {
    const readFileImpl = vi.fn(async (path: string) => {
      expect(path).toBe("/tmp/home/.pi/agent/auth.json");
      return JSON.stringify({
        "vercel-ai-gateway": { type: "api_key", key: "  vck_from_pi  " },
      });
    });

    const key = await resolveHostGatewayKey({
      env: { AI_GATEWAY_API_KEY: "vck_from_env" },
      homeDir: "/tmp/home",
      readFileImpl,
    });
    expect(key).toBe("vck_from_pi");
  });

  it("respects PI_CODING_AGENT_DIR when resolving auth.json", () => {
    expect(
      resolvePiAuthPath(
        { PI_CODING_AGENT_DIR: "/custom/pi" },
        "/tmp/home",
      ),
    ).toBe("/custom/pi/auth.json");
  });

  it("falls back to AI_GATEWAY_API_KEY when Pi auth is missing or malformed", async () => {
    const key = await resolveHostGatewayKey({
      env: { AI_GATEWAY_API_KEY: " vck_from_env " },
      homeDir: "/tmp/home",
      readFileImpl: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(key).toBe("vck_from_env");

    const keyFromMalformed = await resolveHostGatewayKey({
      env: { AI_GATEWAY_API_KEY: "vck_from_env" },
      homeDir: "/tmp/home",
      readFileImpl: async () => "{not-json",
    });
    expect(keyFromMalformed).toBe("vck_from_env");
  });

  it("returns null when neither Pi auth nor AI_GATEWAY_API_KEY is present", async () => {
    const key = await resolveHostGatewayKey({
      env: {},
      homeDir: "/tmp/home",
      readFileImpl: async () => JSON.stringify({ other: { type: "api_key", key: "x" } }),
    });
    expect(key).toBeNull();
  });
});

describe("normalizeAudioMediaType and extractTranscriptionText", () => {
  it("strips codec parameters and normalizes common aliases", () => {
    expect(normalizeAudioMediaType("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizeAudioMediaType("video/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizeAudioMediaType("audio/x-m4a")).toBe("audio/mp4");
    expect(normalizeAudioMediaType("audio/x-wav; charset=binary")).toBe(
      "audio/wav",
    );
  });

  it("infers media type from filename extension when MIME type is empty or generic", () => {
    expect(normalizeAudioMediaType("", "clip.m4a")).toBe("audio/mp4");
    expect(
      normalizeAudioMediaType("application/octet-stream", "voice.ogg"),
    ).toBe("audio/ogg");
    expect(normalizeAudioMediaType(undefined, "unknown")).toBe("audio/webm");
  });

  it("allows empty transcripts for silent recordings and trims surrounding whitespace", () => {
    expect(extractTranscriptionText({ text: "" })).toBe("");
    expect(extractTranscriptionText({ text: "  hello world \n" })).toBe(
      "hello world",
    );
    expect(() => extractTranscriptionText({})).toThrow(
      "unexpected transcription response",
    );
  });
});

describe("transcribeWithGateway", () => {
  it("posts base64 audio to /v4/ai/transcription-model with OpenAI prompt hint", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ text: "Hello from AI Gateway." }), {
        status: 200,
      }),
    );

    const text = await transcribeWithGateway({
      apiKey: "vck_test_key",
      model: "openai/gpt-4o-mini-transcribe",
      audioBase64: "UklGRg==",
      mediaType: "audio/webm;codecs=opus",
      hint: "Vercel AI Gateway, BB",
      fetchImpl: fetchMock,
    });

    expect(text).toBe("Hello from AI Gateway.");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(AI_GATEWAY_TRANSCRIPTION_URL);
    expect(init?.headers).toEqual({
      authorization: "Bearer vck_test_key",
      "ai-gateway-protocol-version": "0.0.1",
      "ai-transcription-model-specification-version": "4",
      "ai-model-id": "openai/gpt-4o-mini-transcribe",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      audio: "UklGRg==",
      mediaType: "audio/webm",
      providerOptions: {
        openai: { prompt: "Vercel AI Gateway, BB" },
      },
    });
  });

  it("omits OpenAI providerOptions for non-OpenAI transcription models", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ text: "Transcript text" }), { status: 200 }),
    );

    await transcribeWithGateway({
      apiKey: "vck_test_key",
      model: "elevenlabs/scribe-v2",
      audioBase64: "UklGRg==",
      mediaType: "audio/wav",
      hint: "custom terms",
      fetchImpl: fetchMock,
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(body).toEqual({
      audio: "UklGRg==",
      mediaType: "audio/wav",
    });
  });

  it("redacts API keys on transcription HTTP errors", async () => {
    const secret = "vck_transcribe_secret";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { message: `Rejected ${secret}` },
        }),
        { status: 403 },
      ),
    );

    await expect(
      transcribeWithGateway({
        apiKey: secret,
        model: "openai/gpt-4o-mini-transcribe",
        audioBase64: "UklGRg==",
        mediaType: "audio/wav",
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(
      "Vercel AI Gateway transcription failed (403): Rejected [redacted]",
    );
  });
});

describe("extractCompatibleCatalog and fetchGatewayModelCatalog", () => {
  it("filters language and HTTP-compatible transcription models and excludes batch/streaming-only entries", () => {
    const catalog = extractCompatibleCatalog({
      data: [
        {
          id: "google/gemini-2.5-flash-lite",
          name: "Gemini 2.5 Flash Lite",
          owned_by: "google",
          type: "language",
          modalities: { input: ["text"], output: ["text"] },
        },
        {
          id: "google/gemini-2.5-flash-lite-batch",
          name: "Gemini 2.5 Flash Lite Batch",
          owned_by: "google",
          type: "language",
        },
        {
          id: "google/gemini-2.5-flash-image",
          name: "Gemini Image",
          owned_by: "google",
          type: "language",
          modalities: { input: ["text"], output: ["image"] },
        },
        {
          id: "openai/gpt-4o-mini-transcribe",
          name: "GPT-4o mini Transcribe",
          owned_by: "openai",
          type: "transcription",
        },
        {
          id: "openai/gpt-transcribe",
          name: "GPT Transcribe",
          owned_by: "openai",
          type: "transcription",
          tags: ["websocket-transcription"],
        },
        {
          id: "openai/gpt-live-transcribe",
          name: "GPT Live Transcribe",
          owned_by: "openai",
          type: "transcription",
          tags: ["websocket-transcription"],
        },
        {
          id: "elevenlabs/scribe-v2-realtime",
          name: "Scribe v2 Realtime",
          owned_by: "elevenlabs",
          type: "transcription",
          tags: ["websocket-transcription"],
        },
        {
          id: "spacexai/grok-stt",
          name: "Grok STT",
          owned_by: "spacexai",
          type: "transcription",
          tags: ["websocket-transcription"],
        },
        {
          id: "openai/tts-1",
          name: "TTS 1",
          owned_by: "openai",
          type: "speech",
        },
      ],
    });

    expect(catalog.text.map((m) => m.id)).toEqual([
      "google/gemini-2.5-flash-lite",
    ]);
    expect(catalog.transcription.map((m) => m.id)).toEqual([
      "openai/gpt-transcribe",
      "openai/gpt-4o-mini-transcribe",
    ]);
  });

  it("matches multi-word queries across name, id, and owner", () => {
    const models = [
      {
        id: "google/gemini-2.5-flash-lite",
        name: "Gemini 2.5 Flash Lite",
        owner: "google",
      },
      {
        id: "anthropic/claude-haiku-4.5",
        name: "Claude Haiku 4.5",
        owner: "anthropic",
      },
    ];
    expect(filterModelsByQuery(models, "gemini lite").map((m) => m.id)).toEqual(
      ["google/gemini-2.5-flash-lite"],
    );
    expect(filterModelsByQuery(models, "anthropic 4.5").map((m) => m.id)).toEqual(
      ["anthropic/claude-haiku-4.5"],
    );
  });

  it("sanitizes stored model config field by field", () => {
    expect(
      sanitizeStoredModelConfig({
        textModel: "openai/gpt-6-luna",
        transcriptionModel: 42,
        reasoningEffort: "low",
      }),
    ).toEqual({
      textModel: "openai/gpt-6-luna",
      transcriptionModel: "openai/gpt-transcribe",
      reasoningEffort: "low",
    });
  });

  it("sends bearer auth when an API key is provided to fetchGatewayModelCatalog", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-4.1-nano",
              name: "GPT-4.1 nano",
              owned_by: "openai",
              type: "language",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const catalog = await fetchGatewayModelCatalog({
      apiKey: "vck_catalog_key",
      fetchImpl: fetchMock,
    });
    expect(catalog.text).toHaveLength(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(AI_GATEWAY_MODELS_URL);
    expect(fetchMock.mock.calls[0]![1]?.headers).toEqual({
      authorization: "Bearer vck_catalog_key",
    });
  });
});

describe("inspectHostGatewayCredentials", () => {
  it("collapses the home directory prefix for display", () => {
    expect(formatDisplayPath("/tmp/home/.pi/agent/auth.json", "/tmp/home")).toBe(
      "~/.pi/agent/auth.json",
    );
    expect(formatDisplayPath("/opt/pi/auth.json", "/tmp/home")).toBe(
      "/opt/pi/auth.json",
    );
  });

  it("reports found Pi auth and missing host env without leaking secrets", async () => {
    const secret = "vck_never_expose_me";
    const report = await inspectHostGatewayCredentials({
      env: {},
      homeDir: "/tmp/home",
      readFileImpl: async () =>
        JSON.stringify({
          "vercel-ai-gateway": { type: "api_key", key: secret },
        }),
    });
    expect(report).toEqual({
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
    });
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("distinguishes missing file, invalid JSON, missing entry, and empty key", async () => {
    const enoent = Object.assign(new Error("not found"), { code: "ENOENT" });
    const missingFile = await inspectHostGatewayCredentials({
      env: { AI_GATEWAY_API_KEY: "vck_env" },
      homeDir: "/tmp/home",
      readFileImpl: async () => {
        throw enoent;
      },
    });
    expect(missingFile.piAuth).toMatchObject({
      state: "missing",
      found: false,
      summary: "File not found",
    });
    expect(missingFile.envKey).toMatchObject({
      state: "found",
      found: true,
      summary: "Found",
    });

    const badJson = await inspectHostGatewayCredentials({
      env: {},
      homeDir: "/tmp/home",
      readFileImpl: async () => "{broken",
    });
    expect(badJson.piAuth).toMatchObject({
      state: "error",
      found: false,
      summary: "Invalid JSON",
    });

    const noEntry = await inspectHostGatewayCredentials({
      env: {},
      homeDir: "/tmp/home",
      readFileImpl: async () => JSON.stringify({ other: {} }),
    });
    expect(noEntry.piAuth).toMatchObject({
      state: "missing",
      found: false,
      summary: "No entry",
    });

    const emptyKey = await inspectHostGatewayCredentials({
      env: {},
      homeDir: "/tmp/home",
      readFileImpl: async () =>
        JSON.stringify({
          "vercel-ai-gateway": { type: "api_key", key: "   " },
        }),
    });
    expect(emptyKey.piAuth).toMatchObject({
      state: "error",
      found: false,
      summary: "Missing key",
    });
  });
});

describe("requestGatewayCompletion, synthesizeSpeechWithGateway, embedWithGateway, and fetchGatewayCredits", () => {
  it("supports systemPrompt, messages, outputSchema, serviceTier, and usage/cost extraction", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '{"ok":true}',
                reasoning: "checked fields",
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 42,
            completion_tokens: 7,
            cost: "0.00012",
          },
        }),
        { status: 200 },
      ),
    );

    const result = await requestGatewayCompletion({
      apiKey: "vck_test_key",
      model: "openai/gpt-6-luna",
      systemPrompt: "Return JSON only.",
      messages: [{ role: "user", content: "Ping" }],
      reasoningEffort: "low",
      maxTokens: 128,
      outputSchema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      schemaName: "ping_result",
      serviceTier: "priority",
      fetchImpl: fetchMock,
    });

    expect(result).toEqual({
      model: "openai/gpt-6-luna",
      text: '{"ok":true}',
      reasoning: "checked fields",
      finishReason: "stop",
      usage: {
        inputTokens: 42,
        outputTokens: 7,
        costUsd: 0.00012,
      },
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(AI_GATEWAY_CHAT_URL);
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "openai/gpt-6-luna",
      messages: [
        { role: "system", content: "Return JSON only." },
        { role: "user", content: "Ping" },
      ],
      max_tokens: 128,
      reasoning_effort: "low",
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "ping_result",
          strict: true,
          schema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
        },
      },
      providerOptions: {
        gateway: { serviceTier: "priority" },
      },
    });
  });

  it("synthesizes speech through /v4/ai/speech-model and validates strict base64", async () => {
    const validBase64 = Buffer.from("fake-mp3-bytes").toString("base64");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ audio: validBase64 }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ audio: "not!valid!base64" }), {
          status: 200,
        }),
      );

    const speech = await synthesizeSpeechWithGateway({
      apiKey: "vck_speech_key",
      model: "openai/gpt-4o-mini-tts",
      text: "Hello BB",
      voice: "nova",
      speed: 1.1,
      outputFormat: "opus",
      fetchImpl: fetchMock,
    });
    expect(speech).toEqual({
      model: "openai/gpt-4o-mini-tts",
      mediaType: "audio/opus",
      audioBase64: validBase64,
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(AI_GATEWAY_SPEECH_URL);
    expect(init?.headers).toEqual({
      authorization: "Bearer vck_speech_key",
      "ai-gateway-protocol-version": "0.0.1",
      "ai-speech-model-specification-version": "4",
      "ai-model-id": "openai/gpt-4o-mini-tts",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      text: "Hello BB",
      outputFormat: "opus",
      voice: "nova",
      speed: 1.1,
    });

    await expect(
      synthesizeSpeechWithGateway({
        apiKey: "vck_speech_key",
        text: "Hello BB",
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow("invalid base64 audio");
  });

  it("embeds inputs in order and validates dimensions and contiguous indices", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              { index: 1, embedding: [0.3, 0.4] },
              { index: 0, embedding: [0.1, 0.2] },
            ],
            usage: { prompt_tokens: 12, cost: 0.00001 },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
          }),
          { status: 200 },
        ),
      );

    const embedded = await embedWithGateway({
      apiKey: "vck_embed_key",
      model: "openai/text-embedding-3-small",
      inputs: ["first", "second"],
      dimensions: 2,
      fetchImpl: fetchMock,
    });
    expect(embedded).toEqual({
      model: "openai/text-embedding-3-small",
      vectors: [
        [0.1, 0.2],
        [0.3, 0.4],
      ],
      usage: { inputTokens: 12, costUsd: 0.00001 },
    });
    expect(fetchMock.mock.calls[0]![0]).toBe(AI_GATEWAY_EMBEDDINGS_URL);

    await expect(
      embedWithGateway({
        apiKey: "vck_embed_key",
        model: "openai/text-embedding-3-small",
        inputs: ["first"],
        dimensions: 2,
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow("returned 3 dimensions; expected 2");
  });

  it("reads /v1/credits when available and returns null on HTTP failure", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ balance: "42.50", total_used: "7.25" }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response("Forbidden", { status: 403 }));

    expect(
      await fetchGatewayCredits({
        apiKey: "vck_credits_key",
        fetchImpl: fetchMock,
      }),
    ).toEqual({ balanceUsd: 42.5, totalUsedUsd: 7.25 });
    expect(fetchMock.mock.calls[0]![0]).toBe(AI_GATEWAY_CREDITS_URL);

    expect(
      await fetchGatewayCredits({
        apiKey: "vck_credits_key",
        fetchImpl: fetchMock,
      }),
    ).toBeNull();
  });
});
