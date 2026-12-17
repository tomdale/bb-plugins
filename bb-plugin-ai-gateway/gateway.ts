import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  gatewayModelIdSchema,
  MAX_HINT_CHARS,
  reasoningEffortSchema,
  type ChatMessage,
  type CompletionUsage,
  type EmbeddingUsage,
  type GatewayCredits,
  type HostCredentialsInspection,
  type ModelCatalogItem,
  type ReasoningEffort,
  type ServiceTier,
  type SpeechOutputFormat,
} from "./contract.js";
import {
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_TRANSCRIPTION_MODEL,
  extractCompatibleCatalog,
} from "./models.js";

export {
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_TRANSCRIPTION_MODEL,
} from "./models.js";

export const DEFAULT_SPEECH_MODEL = "openai/gpt-4o-mini-tts";
export const DEFAULT_SPEECH_OUTPUT_FORMAT: SpeechOutputFormat = "mp3";

export const AI_GATEWAY_CHAT_URL =
  "https://ai-gateway.vercel.sh/v1/chat/completions";
export const AI_GATEWAY_TRANSCRIPTION_URL =
  "https://ai-gateway.vercel.sh/v4/ai/transcription-model";
export const AI_GATEWAY_SPEECH_URL =
  "https://ai-gateway.vercel.sh/v4/ai/speech-model";
export const AI_GATEWAY_EMBEDDINGS_URL =
  "https://ai-gateway.vercel.sh/v1/embeddings";
export const AI_GATEWAY_MODELS_URL = "https://ai-gateway.vercel.sh/v1/models";
export const AI_GATEWAY_CREDITS_URL = "https://ai-gateway.vercel.sh/v1/credits";

const MAX_COMPLETION_TOKENS = 512;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_TRANSCRIPTION_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SPEECH_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_SPEECH_RESPONSE_BYTES =
  Math.ceil(MAX_SPEECH_AUDIO_BYTES / 3) * 4 + 64 * 1024;
const MAX_EMBEDDINGS_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_MODELS_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CREDITS_RESPONSE_BYTES = 16 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 240;
const MAX_REASONING_CHARS = 100_000;

export const MISSING_KEY_MESSAGE =
  "No Vercel AI Gateway API key found. Add one in Vercel AI Gateway plugin settings, set AI_GATEWAY_API_KEY, or configure vercel-ai-gateway in Pi.";

const SPEECH_OUTPUT_MEDIA_TYPES: Record<SpeechOutputFormat, string> = {
  mp3: "audio/mpeg",
  opus: "audio/opus",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm",
};

const MIME_TYPE_ALIASES: Record<string, string> = {
  "audio/webm": "audio/webm",
  "video/webm": "audio/webm",
  "audio/ogg": "audio/ogg",
  "audio/opus": "audio/ogg",
  "audio/mp4": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/mpeg": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/flac": "audio/flac",
  "audio/x-flac": "audio/flac",
  "audio/aac": "audio/aac",
};

const EXTENSION_MIME_TYPES: Record<string, string> = {
  webm: "audio/webm",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  mp4: "audio/mp4",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  mpeg: "audio/mpeg",
  mpga: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  aac: "audio/aac",
};

const contentPartSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
});

const chatCompletionsResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z
            .union([z.string(), z.array(contentPartSchema)])
            .nullable()
            .optional(),
          reasoning: z.string().nullable().optional(),
        }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
      cost: z.union([z.number(), z.string()]).optional(),
    })
    .optional(),
  provider_metadata: z
    .object({
      gateway: z
        .object({
          cost: z.union([z.number(), z.string()]).optional(),
          gatewayCost: z.union([z.number(), z.string()]).optional(),
        })
        .optional(),
    })
    .optional(),
  providerMetadata: z
    .object({
      gateway: z
        .object({
          cost: z.union([z.number(), z.string()]).optional(),
          gatewayCost: z.union([z.number(), z.string()]).optional(),
        })
        .optional(),
    })
    .optional(),
});

const transcriptionResponseSchema = z.object({
  text: z.string(),
});

const embeddingsResponseSchema = z.object({
  data: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      embedding: z.array(z.number()),
    }),
  ),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      total_tokens: z.number().optional(),
      cost: z.union([z.number(), z.string()]).optional(),
    })
    .optional(),
  provider_metadata: z
    .object({
      gateway: z
        .object({
          cost: z.union([z.number(), z.string()]).optional(),
          gatewayCost: z.union([z.number(), z.string()]).optional(),
        })
        .optional(),
    })
    .optional(),
  providerMetadata: z
    .object({
      gateway: z
        .object({
          cost: z.union([z.number(), z.string()]).optional(),
          gatewayCost: z.union([z.number(), z.string()]).optional(),
        })
        .optional(),
    })
    .optional(),
});

function parseFiniteNonNegativeNumber(value: unknown): number | null {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : NaN;
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function sanitizeErrorMessage(
  message: string,
  apiKey?: string,
): string {
  let redacted = message;
  if (apiKey && apiKey.length > 0) {
    redacted = redacted.replaceAll(apiKey, "[redacted]");
  }
  return redacted
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_MESSAGE_CHARS);
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel();
    throw new Error("Vercel AI Gateway response exceeded the size limit.");
  }
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Vercel AI Gateway response exceeded the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export function extractGatewayError(
  body: string,
  apiKey?: string,
): string | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return undefined;
  }
  const error = "error" in payload ? payload.error : undefined;
  const rawMessage =
    typeof error === "string"
      ? error
      : typeof error === "object" && error !== null && "message" in error
        ? error.message
        : undefined;
  if (typeof rawMessage !== "string") return undefined;
  const safe = sanitizeErrorMessage(rawMessage, apiKey);
  return safe.length > 0 ? safe : undefined;
}

export interface GatewayCompletionResult {
  model: string;
  text: string;
  reasoning: string | null;
  finishReason: string | null;
  usage: CompletionUsage;
}

export function extractCompletionResult(
  payload: unknown,
  model: string,
): GatewayCompletionResult {
  const parsed = chatCompletionsResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("Vercel AI Gateway returned an unexpected response shape.");
  }
  const choice = parsed.data.choices[0]!;
  const content = choice.message.content;
  const rawText =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter(
              (part) => part.type === "text" && typeof part.text === "string",
            )
            .map((part) => part.text)
            .join("")
        : "";
  const text = rawText.trim();
  if (text.length === 0) {
    throw new Error("Vercel AI Gateway returned an empty completion.");
  }
  const reasoningRaw = choice.message.reasoning?.trim() ?? "";
  const gw =
    parsed.data.providerMetadata?.gateway ??
    parsed.data.provider_metadata?.gateway;
  const inputTokens = Math.max(
    0,
    Math.trunc(parsed.data.usage?.prompt_tokens ?? 0),
  );
  const outputTokens = Math.max(
    0,
    Math.trunc(parsed.data.usage?.completion_tokens ?? 0),
  );
  const costUsd = parseFiniteNonNegativeNumber(
    gw?.gatewayCost ?? gw?.cost ?? parsed.data.usage?.cost,
  );
  return {
    model,
    text,
    reasoning:
      reasoningRaw.length > 0
        ? reasoningRaw.slice(0, MAX_REASONING_CHARS)
        : null,
    finishReason: choice.finish_reason ?? null,
    usage: {
      inputTokens,
      outputTokens,
      costUsd,
    },
  };
}

export function extractCompletionText(payload: unknown): string {
  return extractCompletionResult(payload, DEFAULT_MODEL).text;
}

export function extractTranscriptionText(payload: unknown): string {
  const parsed = transcriptionResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      "Vercel AI Gateway returned an unexpected transcription response.",
    );
  }
  // Empty string is valid for recordings with no speech; BB handles it quietly.
  return parsed.data.text.trim();
}

/**
 * Strips MIME parameters (such as `;codecs=opus` from MediaRecorder) because
 * Vercel AI Gateway's `/v4/ai/transcription-model` rejects parameterized media
 * types, and falls back to the filename extension when the MIME type is blank
 * or generic.
 */
export function normalizeAudioMediaType(
  mimeType: string | undefined,
  filename?: string,
): string {
  const baseMime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (baseMime.length > 0 && baseMime !== "application/octet-stream") {
    return MIME_TYPE_ALIASES[baseMime] ?? baseMime;
  }
  const extension = filename?.split(".").pop()?.trim().toLowerCase() ?? "";
  if (extension.length > 0 && extension in EXTENSION_MIME_TYPES) {
    return EXTENSION_MIME_TYPES[extension]!;
  }
  return "audio/webm";
}

function validateStrictBase64Audio(payload: unknown): string {
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload) ||
    !("audio" in payload) ||
    typeof payload.audio !== "string"
  ) {
    throw new Error("Vercel AI Gateway returned an invalid speech response.");
  }
  const encoded = payload.audio;
  if (encoded.length === 0 || encoded.length % 4 !== 0) {
    throw new Error("Vercel AI Gateway returned invalid base64 audio.");
  }
  const decodedLength =
    (encoded.length / 4) * 3 -
    (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
  if (decodedLength === 0) {
    throw new Error("Vercel AI Gateway returned empty audio.");
  }
  if (decodedLength > MAX_SPEECH_AUDIO_BYTES) {
    throw new Error("Generated audio exceeds the 10 MiB limit.");
  }
  if (
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      encoded,
    )
  ) {
    throw new Error("Vercel AI Gateway returned invalid base64 audio.");
  }
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (
    (encoded.endsWith("==") &&
      (alphabet.indexOf(encoded.at(-3) ?? "") & 15) !== 0) ||
    (encoded.endsWith("=") &&
      !encoded.endsWith("==") &&
      (alphabet.indexOf(encoded.at(-2) ?? "") & 3) !== 0)
  ) {
    throw new Error("Vercel AI Gateway returned invalid base64 audio.");
  }
  return encoded;
}

export interface GatewayCompleteRequestOptions {
  apiKey: string;
  model: string;
  prompt?: string;
  messages?: readonly ChatMessage[];
  systemPrompt?: string;
  reasoningEffort?: ReasoningEffort;
  maxTokens?: number;
  outputSchema?: Record<string, unknown>;
  schemaName?: string;
  serviceTier?: ServiceTier;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function requestGatewayCompletion({
  apiKey,
  model,
  prompt,
  messages,
  systemPrompt,
  reasoningEffort = DEFAULT_REASONING_EFFORT,
  maxTokens = MAX_COMPLETION_TOKENS,
  outputSchema,
  schemaName,
  serviceTier,
  signal,
  fetchImpl = fetch,
}: GatewayCompleteRequestOptions): Promise<GatewayCompletionResult> {
  const trimmedKey = apiKey.trim();
  if (trimmedKey.length === 0) {
    throw new Error(MISSING_KEY_MESSAGE);
  }
  const parsedModel = gatewayModelIdSchema.safeParse(model);
  if (!parsedModel.success) {
    throw new Error(
      parsedModel.error.issues[0]?.message ?? "Invalid AI Gateway model ID.",
    );
  }
  const parsedEffort = reasoningEffortSchema.safeParse(reasoningEffort);
  if (!parsedEffort.success) {
    throw new Error("Invalid reasoning effort setting.");
  }

  let resolvedMessages: ChatMessage[];
  if (messages && messages.length > 0) {
    resolvedMessages =
      systemPrompt && systemPrompt.trim().length > 0
        ? [{ role: "system", content: systemPrompt }, ...messages]
        : [...messages];
  } else {
    if (!prompt || prompt.trim().length === 0) {
      throw new Error("Prompt must not be empty.");
    }
    resolvedMessages =
      systemPrompt && systemPrompt.trim().length > 0
        ? [
            { role: "system", content: systemPrompt },
            { role: "user", content: prompt },
          ]
        : [{ role: "user", content: prompt }];
  }

  const requestBody: Record<string, unknown> = {
    model: parsedModel.data,
    messages: resolvedMessages,
    max_tokens: maxTokens,
  };
  // Omitting reasoning_effort keeps each provider's default behavior, avoiding
  // thinking-token spikes on models that treat explicit flags differently.
  if (parsedEffort.data !== "default") {
    requestBody.reasoning_effort = parsedEffort.data;
  }
  if (outputSchema !== undefined) {
    requestBody.response_format = {
      type: "json_schema",
      json_schema: {
        name: schemaName ?? "response",
        strict: true,
        schema: outputSchema,
      },
    };
  }
  if (serviceTier !== undefined && serviceTier !== "default") {
    requestBody.providerOptions = {
      gateway: { serviceTier },
    };
  }

  let response: Response;
  try {
    response = await fetchImpl(AI_GATEWAY_CHAT_URL, {
      method: "POST",
      signal,
      headers: {
        authorization: `Bearer ${trimmedKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(requestBody),
    });
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Vercel AI Gateway request was cancelled.");
    }
    const detail =
      error instanceof Error
        ? sanitizeErrorMessage(error.message, trimmedKey)
        : "";
    throw new Error(
      detail
        ? `Could not connect to Vercel AI Gateway: ${detail}`
        : "Could not connect to Vercel AI Gateway.",
    );
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      const errorBody = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
      detail = extractGatewayError(errorBody, trimmedKey);
    } catch {
      await response.body?.cancel();
    }
    throw new Error(
      `Vercel AI Gateway returned HTTP ${response.status}${detail ? `: ${detail}` : "."}`,
    );
  }

  const rawBody = await readBoundedText(response, MAX_RESPONSE_BYTES);
  if (rawBody.length === 0) {
    throw new Error("Vercel AI Gateway returned an empty response.");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new Error("Vercel AI Gateway returned malformed JSON.");
  }
  return extractCompletionResult(payload, parsedModel.data);
}

export interface GatewayCompleteOptions {
  apiKey: string;
  model: string;
  prompt: string;
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function completeWithGateway(
  options: GatewayCompleteOptions,
): Promise<string> {
  const result = await requestGatewayCompletion(options);
  return result.text;
}

export interface GatewayTranscribeOptions {
  apiKey: string;
  model: string;
  audioBase64: string;
  mediaType: string;
  hint?: string | null;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function transcribeWithGateway({
  apiKey,
  model,
  audioBase64,
  mediaType,
  hint = null,
  signal,
  fetchImpl = fetch,
}: GatewayTranscribeOptions): Promise<string> {
  const trimmedKey = apiKey.trim();
  if (trimmedKey.length === 0) {
    throw new Error(MISSING_KEY_MESSAGE);
  }
  const parsedModel = gatewayModelIdSchema.safeParse(model);
  if (!parsedModel.success) {
    throw new Error(
      parsedModel.error.issues[0]?.message ??
        "Invalid AI Gateway transcription model ID.",
    );
  }
  if (audioBase64.length === 0) {
    throw new Error("Audio recording must not be empty.");
  }
  const normalizedMediaType = normalizeAudioMediaType(mediaType);
  const trimmedHint = hint?.trim().slice(0, MAX_HINT_CHARS) || null;

  const requestBody: Record<string, unknown> = {
    audio: audioBase64,
    mediaType: normalizedMediaType,
  };
  if (
    trimmedHint !== null &&
    parsedModel.data.toLowerCase().startsWith("openai/")
  ) {
    requestBody.providerOptions = {
      openai: { prompt: trimmedHint },
    };
  }

  let response: Response;
  try {
    response = await fetchImpl(AI_GATEWAY_TRANSCRIPTION_URL, {
      method: "POST",
      signal,
      headers: {
        authorization: `Bearer ${trimmedKey}`,
        "ai-gateway-protocol-version": "0.0.1",
        "ai-transcription-model-specification-version": "4",
        "ai-model-id": parsedModel.data,
        "content-type": "application/json",
      },
      body: JSON.stringify(requestBody),
    });
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Vercel AI Gateway transcription was cancelled.");
    }
    const detail =
      error instanceof Error
        ? sanitizeErrorMessage(error.message, trimmedKey)
        : "";
    throw new Error(
      detail
        ? `Could not connect to Vercel AI Gateway: ${detail}`
        : "Could not connect to Vercel AI Gateway.",
    );
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      const errorBody = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
      detail = extractGatewayError(errorBody, trimmedKey);
    } catch {
      await response.body?.cancel();
    }
    throw new Error(
      `Vercel AI Gateway transcription failed (${response.status})${detail ? `: ${detail}` : "."}`,
    );
  }

  const rawBody = await readBoundedText(
    response,
    MAX_TRANSCRIPTION_RESPONSE_BYTES,
  );
  if (rawBody.length === 0) {
    throw new Error(
      "Vercel AI Gateway returned an empty transcription response.",
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new Error("Vercel AI Gateway returned malformed transcription JSON.");
  }
  return extractTranscriptionText(payload);
}

export interface GatewaySpeechOptions {
  apiKey: string;
  model?: string;
  text: string;
  voice?: string;
  speed?: number;
  outputFormat?: SpeechOutputFormat;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface GatewaySpeechResult {
  model: string;
  mediaType: string;
  audioBase64: string;
}

export async function synthesizeSpeechWithGateway({
  apiKey,
  model = DEFAULT_SPEECH_MODEL,
  text,
  voice,
  speed,
  outputFormat = DEFAULT_SPEECH_OUTPUT_FORMAT,
  signal,
  fetchImpl = fetch,
}: GatewaySpeechOptions): Promise<GatewaySpeechResult> {
  const trimmedKey = apiKey.trim();
  if (trimmedKey.length === 0) {
    throw new Error(MISSING_KEY_MESSAGE);
  }
  const parsedModel = gatewayModelIdSchema.safeParse(model);
  if (!parsedModel.success) {
    throw new Error(
      parsedModel.error.issues[0]?.message ??
        "Invalid AI Gateway speech model ID.",
    );
  }
  if (text.trim().length === 0) {
    throw new Error("Speech text must not be empty.");
  }

  const requestBody: Record<string, unknown> = {
    text,
    outputFormat,
  };
  if (voice !== undefined) requestBody.voice = voice;
  if (speed !== undefined) requestBody.speed = speed;

  let response: Response;
  try {
    response = await fetchImpl(AI_GATEWAY_SPEECH_URL, {
      method: "POST",
      signal,
      headers: {
        authorization: `Bearer ${trimmedKey}`,
        "ai-gateway-protocol-version": "0.0.1",
        "ai-speech-model-specification-version": "4",
        "ai-model-id": parsedModel.data,
        "content-type": "application/json",
      },
      body: JSON.stringify(requestBody),
    });
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Vercel AI Gateway speech request was cancelled.");
    }
    const detail =
      error instanceof Error
        ? sanitizeErrorMessage(error.message, trimmedKey)
        : "";
    throw new Error(
      detail
        ? `Could not connect to Vercel AI Gateway: ${detail}`
        : "Could not connect to Vercel AI Gateway.",
    );
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      const errorBody = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
      detail = extractGatewayError(errorBody, trimmedKey);
    } catch {
      await response.body?.cancel();
    }
    throw new Error(
      `Vercel AI Gateway speech request failed (${response.status})${detail ? `: ${detail}` : "."}`,
    );
  }

  const rawBody = await readBoundedText(response, MAX_SPEECH_RESPONSE_BYTES);
  if (rawBody.length === 0) {
    throw new Error("Vercel AI Gateway returned an empty speech response.");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new Error("Vercel AI Gateway returned malformed speech JSON.");
  }
  const audioBase64 = validateStrictBase64Audio(payload);
  return {
    model: parsedModel.data,
    mediaType: SPEECH_OUTPUT_MEDIA_TYPES[outputFormat],
    audioBase64,
  };
}

export interface GatewayEmbedOptions {
  apiKey: string;
  model: string;
  inputs: readonly string[];
  dimensions?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface GatewayEmbedResult {
  model: string;
  vectors: number[][];
  usage: EmbeddingUsage;
}

export async function embedWithGateway({
  apiKey,
  model,
  inputs,
  dimensions,
  signal,
  fetchImpl = fetch,
}: GatewayEmbedOptions): Promise<GatewayEmbedResult> {
  const trimmedKey = apiKey.trim();
  if (trimmedKey.length === 0) {
    throw new Error(MISSING_KEY_MESSAGE);
  }
  const parsedModel = gatewayModelIdSchema.safeParse(model);
  if (!parsedModel.success) {
    throw new Error(
      parsedModel.error.issues[0]?.message ??
        "Invalid AI Gateway embedding model ID.",
    );
  }
  if (inputs.length === 0) {
    throw new Error("Embedding inputs must not be empty.");
  }

  const requestBody: Record<string, unknown> = {
    model: parsedModel.data,
    input: [...inputs],
  };
  if (dimensions !== undefined) {
    requestBody.dimensions = dimensions;
  }

  let response: Response;
  try {
    response = await fetchImpl(AI_GATEWAY_EMBEDDINGS_URL, {
      method: "POST",
      signal,
      headers: {
        authorization: `Bearer ${trimmedKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(requestBody),
    });
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Vercel AI Gateway embeddings request was cancelled.");
    }
    const detail =
      error instanceof Error
        ? sanitizeErrorMessage(error.message, trimmedKey)
        : "";
    throw new Error(
      detail
        ? `Could not connect to Vercel AI Gateway: ${detail}`
        : "Could not connect to Vercel AI Gateway.",
    );
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      const errorBody = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
      detail = extractGatewayError(errorBody, trimmedKey);
    } catch {
      await response.body?.cancel();
    }
    throw new Error(
      `Vercel AI Gateway embeddings failed (${response.status})${detail ? `: ${detail}` : "."}`,
    );
  }

  const rawBody = await readBoundedText(
    response,
    MAX_EMBEDDINGS_RESPONSE_BYTES,
  );
  if (rawBody.length === 0) {
    throw new Error("Vercel AI Gateway returned an empty embeddings response.");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new Error("Vercel AI Gateway returned malformed embeddings JSON.");
  }
  const parsed = embeddingsResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      "Vercel AI Gateway returned an unexpected embeddings response shape.",
    );
  }
  if (parsed.data.data.length !== inputs.length) {
    throw new Error(
      `Vercel AI Gateway embeddings returned ${parsed.data.data.length} vectors for ${inputs.length} inputs.`,
    );
  }
  const sorted = [...parsed.data.data].sort((a, b) => a.index - b.index);
  const vectors = sorted.map((item, idx) => {
    if (item.index !== idx) {
      throw new Error(
        `Vercel AI Gateway embeddings returned non-contiguous index ${item.index} at position ${idx}.`,
      );
    }
    if (dimensions !== undefined && item.embedding.length !== dimensions) {
      throw new Error(
        `Vercel AI Gateway embeddings returned ${item.embedding.length} dimensions; expected ${dimensions}.`,
      );
    }
    return item.embedding;
  });
  const gw =
    parsed.data.providerMetadata?.gateway ??
    parsed.data.provider_metadata?.gateway;
  const inputTokens = Math.max(
    0,
    Math.trunc(
      parsed.data.usage?.prompt_tokens ?? parsed.data.usage?.total_tokens ?? 0,
    ),
  );
  const costUsd = parseFiniteNonNegativeNumber(
    gw?.gatewayCost ?? gw?.cost ?? parsed.data.usage?.cost,
  );
  return {
    model: parsedModel.data,
    vectors,
    usage: { inputTokens, costUsd },
  };
}

export interface GatewayCreditsOptions {
  apiKey: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * Best-effort credit balance lookup for live diagnostics (`bb ai-gateway test`).
 * Returns `null` when the key does not permit credits inspection or the
 * endpoint returns an unrecognized shape.
 */
export async function fetchGatewayCredits({
  apiKey,
  signal,
  fetchImpl = fetch,
}: GatewayCreditsOptions): Promise<GatewayCredits | null> {
  const trimmedKey = apiKey.trim();
  if (trimmedKey.length === 0) return null;
  let response: Response;
  try {
    response = await fetchImpl(AI_GATEWAY_CREDITS_URL, {
      method: "GET",
      signal,
      headers: {
        authorization: `Bearer ${trimmedKey}`,
      },
    });
  } catch {
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  let rawBody: string;
  try {
    rawBody = await readBoundedText(response, MAX_CREDITS_RESPONSE_BYTES);
  } catch {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const balanceUsd = parseFiniteNonNegativeNumber(record.balance);
  const totalUsedUsd = parseFiniteNonNegativeNumber(record.total_used);
  if (balanceUsd === null && totalUsedUsd === null) {
    return null;
  }
  return { balanceUsd, totalUsedUsd };
}

export interface GatewayListModelsOptions {
  apiKey?: string | null;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function fetchGatewayModelCatalog({
  apiKey = null,
  signal,
  fetchImpl = fetch,
}: GatewayListModelsOptions = {}): Promise<{
  text: ModelCatalogItem[];
  transcription: ModelCatalogItem[];
}> {
  const trimmedKey = apiKey?.trim() || null;
  const headers: Record<string, string> = {};
  if (trimmedKey !== null) {
    headers.authorization = `Bearer ${trimmedKey}`;
  }

  let response: Response;
  try {
    response = await fetchImpl(AI_GATEWAY_MODELS_URL, {
      method: "GET",
      signal,
      headers,
    });
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Model catalog request was cancelled.");
    }
    const detail =
      error instanceof Error
        ? sanitizeErrorMessage(error.message, trimmedKey ?? undefined)
        : "";
    throw new Error(
      detail
        ? `Could not load Vercel AI Gateway models: ${detail}`
        : "Could not load Vercel AI Gateway models.",
    );
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      const errorBody = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
      detail = extractGatewayError(errorBody, trimmedKey ?? undefined);
    } catch {
      await response.body?.cancel();
    }
    throw new Error(
      `Could not load Vercel AI Gateway models (${response.status})${detail ? `: ${detail}` : "."}`,
    );
  }

  const rawBody = await readBoundedText(response, MAX_MODELS_RESPONSE_BYTES);
  if (rawBody.length === 0) {
    throw new Error("Vercel AI Gateway returned an empty model catalog.");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new Error("Vercel AI Gateway returned malformed model catalog JSON.");
  }
  return extractCompatibleCatalog(payload);
}

export function resolvePiAuthPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  const agentDir =
    env.PI_CODING_AGENT_DIR?.trim() || join(homeDir, ".pi", "agent");
  return join(agentDir, "auth.json");
}

export interface ResolveHostGatewayKeyOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  readFileImpl?: (path: string, encoding: "utf8") => Promise<string>;
}

export function formatDisplayPath(
  filePath: string,
  homeDir: string = homedir(),
): string {
  const normalizedHome = homeDir.replace(/[\\/]+$/, "");
  if (
    normalizedHome.length > 0 &&
    (filePath === normalizedHome ||
      filePath.startsWith(`${normalizedHome}/`) ||
      filePath.startsWith(`${normalizedHome}\\`))
  ) {
    return `~${filePath.slice(normalizedHome.length)}`;
  }
  return filePath;
}

/**
 * Probes host-side credential sources without exposing any secret values,
 * returning what was checked and why each source matched or did not match.
 */
export async function inspectHostGatewayCredentials({
  env = process.env,
  homeDir = homedir(),
  readFileImpl = readFile,
}: ResolveHostGatewayKeyOptions = {}): Promise<HostCredentialsInspection> {
  const authPath = resolvePiAuthPath(env, homeDir);
  const displayAuthPath = formatDisplayPath(authPath, homeDir);

  let piAuth: HostCredentialsInspection["piAuth"];
  let rawFile: string | null = null;
  try {
    rawFile = await readFileImpl(authPath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : null;
    if (code === "ENOENT") {
      piAuth = {
        location: displayAuthPath,
        state: "missing",
        found: false,
        summary: "File not found",
        detail: null,
      };
    } else {
      piAuth = {
        location: displayAuthPath,
        state: "error",
        found: false,
        summary: "Unreadable",
        detail: code
          ? `Could not read ${displayAuthPath} (${code}).`
          : `Could not read ${displayAuthPath}.`,
      };
    }
  }

  if (rawFile !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawFile);
    } catch {
      piAuth = {
        location: displayAuthPath,
        state: "error",
        found: false,
        summary: "Invalid JSON",
        detail: `${displayAuthPath} is not valid JSON.`,
      };
      parsed = null;
    }

    if (parsed !== null) {
      if (typeof parsed !== "object" || Array.isArray(parsed)) {
        piAuth = {
          location: displayAuthPath,
          state: "error",
          found: false,
          summary: "Invalid format",
          detail: `${displayAuthPath} must contain a JSON object.`,
        };
      } else if (!("vercel-ai-gateway" in parsed)) {
        piAuth = {
          location: displayAuthPath,
          state: "missing",
          found: false,
          summary: "No entry",
          detail: "No vercel-ai-gateway entry in auth.json.",
        };
      } else {
        const entry = (parsed as Record<string, unknown>)["vercel-ai-gateway"];
        if (
          typeof entry === "object" &&
          entry !== null &&
          !Array.isArray(entry) &&
          "type" in entry &&
          entry.type === "api_key" &&
          "key" in entry &&
          typeof entry.key === "string" &&
          entry.key.trim().length > 0
        ) {
          piAuth = {
            location: displayAuthPath,
            state: "found",
            found: true,
            summary: "Found",
            detail: null,
          };
        } else {
          piAuth = {
            location: displayAuthPath,
            state: "error",
            found: false,
            summary: "Missing key",
            detail:
              "vercel-ai-gateway entry is present without a non-empty api_key.",
          };
        }
      }
    }
  }

  const hasHostEnvKey = Boolean(env.AI_GATEWAY_API_KEY?.trim());
  const envKey: HostCredentialsInspection["envKey"] = hasHostEnvKey
    ? {
        location: "Primary machine environment",
        state: "found",
        found: true,
        summary: "Found",
        detail: null,
      }
    : {
        location: "Primary machine environment",
        state: "missing",
        found: false,
        summary: "Not set",
        detail: null,
      };

  return { piAuth: piAuth!, envKey };
}

/**
 * Resolves the host's AI Gateway key with the same precedence Pi uses:
 * Pi's stored `vercel-ai-gateway` API key first, then `AI_GATEWAY_API_KEY`.
 */
export async function resolveHostGatewayKey({
  env = process.env,
  homeDir = homedir(),
  readFileImpl = readFile,
}: ResolveHostGatewayKeyOptions = {}): Promise<string | null> {
  const authPath = resolvePiAuthPath(env, homeDir);
  try {
    const raw = await readFileImpl(authPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "vercel-ai-gateway" in parsed
    ) {
      const entry = (parsed as Record<string, unknown>)["vercel-ai-gateway"];
      if (
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        "type" in entry &&
        entry.type === "api_key" &&
        "key" in entry &&
        typeof entry.key === "string"
      ) {
        const key = entry.key.trim();
        if (key.length > 0) return key;
      }
    }
  } catch {
    // Missing or unreadable Pi auth file; fall back to the environment.
  }
  const envKey = env.AI_GATEWAY_API_KEY?.trim();
  return envKey && envKey.length > 0 ? envKey : null;
}

export const GATEWAY_DEFAULTS = {
  model: DEFAULT_MODEL,
  transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL,
  reasoningEffort: DEFAULT_REASONING_EFFORT,
} as const;
