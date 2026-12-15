import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  gatewayModelIdSchema,
  MAX_HINT_CHARS,
  reasoningEffortSchema,
  type HostCredentialsInspection,
  type ModelCatalogItem,
  type ReasoningEffort,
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

export const AI_GATEWAY_CHAT_URL =
  "https://ai-gateway.vercel.sh/v1/chat/completions";
export const AI_GATEWAY_TRANSCRIPTION_URL =
  "https://ai-gateway.vercel.sh/v4/ai/transcription-model";
export const AI_GATEWAY_MODELS_URL = "https://ai-gateway.vercel.sh/v1/models";

const MAX_COMPLETION_TOKENS = 512;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_TRANSCRIPTION_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODELS_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 240;

export const MISSING_KEY_MESSAGE =
  "No Vercel AI Gateway API key found. Add one in Vercel AI Gateway plugin settings, set AI_GATEWAY_API_KEY, or configure vercel-ai-gateway in Pi.";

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
        }),
      }),
    )
    .min(1),
});

const transcriptionResponseSchema = z.object({
  text: z.string(),
});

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

export function extractCompletionText(payload: unknown): string {
  const parsed = chatCompletionsResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("Vercel AI Gateway returned an unexpected response shape.");
  }
  const content = parsed.data.choices[0]!.message.content;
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
  return text;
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

export interface GatewayCompleteOptions {
  apiKey: string;
  model: string;
  prompt: string;
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function completeWithGateway({
  apiKey,
  model,
  prompt,
  reasoningEffort = DEFAULT_REASONING_EFFORT,
  signal,
  fetchImpl = fetch,
}: GatewayCompleteOptions): Promise<string> {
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
  if (prompt.trim().length === 0) {
    throw new Error("Prompt must not be empty.");
  }

  const requestBody: Record<string, unknown> = {
    model: parsedModel.data,
    messages: [{ role: "user", content: prompt }],
    max_tokens: MAX_COMPLETION_TOKENS,
  };
  // Omitting reasoning_effort keeps each provider's default behavior, avoiding
  // thinking-token spikes on models that treat explicit flags differently.
  if (parsedEffort.data !== "default") {
    requestBody.reasoning_effort = parsedEffort.data;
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
  return extractCompletionText(payload);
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
