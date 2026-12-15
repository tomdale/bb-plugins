import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  gatewayModelIdSchema,
  reasoningEffortSchema,
  type ReasoningEffort,
} from "./contract.js";

export const DEFAULT_MODEL = "google/gemini-2.5-flash-lite";
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "default";
export const AI_GATEWAY_CHAT_URL =
  "https://ai-gateway.vercel.sh/v1/chat/completions";

const MAX_COMPLETION_TOKENS = 512;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 240;

export const MISSING_KEY_MESSAGE =
  "No Vercel AI Gateway API key found. Add one in AI Gateway plugin settings, set AI_GATEWAY_API_KEY, or configure vercel-ai-gateway in Pi.";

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
  apiKey: string,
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
            .filter((part) => part.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("")
        : "";
  const text = rawText.trim();
  if (text.length === 0) {
    throw new Error("Vercel AI Gateway returned an empty completion.");
  }
  return text;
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

export function resolvePiAuthPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(homeDir, ".pi", "agent");
  return join(agentDir, "auth.json");
}

export interface ResolveHostGatewayKeyOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  readFileImpl?: (path: string, encoding: "utf8") => Promise<string>;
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
