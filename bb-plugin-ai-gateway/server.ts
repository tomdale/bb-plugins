import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  gatewayModelIdSchema,
  hostContract,
  MAX_AUDIO_BYTES,
  MAX_HINT_CHARS,
  reasoningEffortSchema,
  reasoningEffortValues,
  type ReasoningEffort,
} from "./contract.js";
import {
  completeWithGateway,
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_TRANSCRIPTION_MODEL,
  normalizeAudioMediaType,
  sanitizeErrorMessage,
  transcribeWithGateway,
} from "./gateway.js";

const SERVICE_ID = "ai-gateway";
const SERVICE_DISPLAY_NAME = "Vercel AI Gateway";
const HOST_COMPLETE_TIMEOUT_MS = 8_000;
const HOST_TRANSCRIBE_TIMEOUT_MS = 65_000;
const HOST_RPC_GRACE_MS = 2_000;
const HOST_STATUS_TIMEOUT_MS = 5_000;

const NO_PRIMARY_HOST_MESSAGE =
  "Add an API key in AI Gateway plugin settings or connect a primary machine with Pi AI Gateway credentials.";

type AiGatewayKeyScope = { scope: "global" };

function environmentKeyResolver(
  bb: BbPluginApi,
): ((scope: AiGatewayKeyScope) => Promise<string | undefined>) | null {
  if (!("experimental_resolveAiGatewayApiKey" in bb)) return null;
  const resolve = bb.experimental_resolveAiGatewayApiKey;
  if (typeof resolve !== "function") return null;
  return async (scope) => {
    const value: unknown = await resolve.call(bb, scope);
    return typeof value === "string" ? value : undefined;
  };
}

function parseReasoningEffort(value: unknown): ReasoningEffort {
  const parsed = reasoningEffortSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_REASONING_EFFORT;
}

export default async function plugin(bb: BbPluginApi) {
  const resolveEnvironmentKey = environmentKeyResolver(bb);
  const host = bb.hosts.experimental_client({ contract: hostContract });

  const settings = bb.settings.define({
    apiKey: {
      type: "string",
      label: "API key override",
      description:
        "Optional server-side Vercel AI Gateway key. Leave blank to use Pi's vercel-ai-gateway key or AI_GATEWAY_API_KEY on the primary machine.",
      secret: true,
    },
    model: {
      type: "string",
      label: "Model",
      description:
        "Vercel AI Gateway model ID for thread titles and commit messages (for example google/gemini-2.5-flash-lite or openai/gpt-4.1-nano).",
      default: DEFAULT_MODEL,
      experimental_schema: gatewayModelIdSchema,
    },
    transcriptionModel: {
      type: "string",
      label: "Transcription model",
      description:
        "Vercel AI Gateway transcription model ID for voice input (for example openai/gpt-4o-mini-transcribe or openai/gpt-4o-transcribe).",
      default: DEFAULT_TRANSCRIPTION_MODEL,
      experimental_schema: gatewayModelIdSchema,
    },
    reasoningEffort: {
      type: "select",
      label: "Reasoning effort",
      description:
        "Optional reasoning_effort passed to AI Gateway for text tasks. Provider default omits the field.",
      options: [...reasoningEffortValues],
      experimental_optionLabels: {
        default: "Provider default",
        none: "None",
        minimal: "Minimal",
        low: "Low",
      },
      default: DEFAULT_REASONING_EFFORT,
    },
  });

  async function resolveServerApiKey(
    configuredKey: string | undefined,
  ): Promise<string | null> {
    const override = configuredKey?.trim();
    if (override) return override;
    const resolvedEnv = (
      await resolveEnvironmentKey?.({ scope: "global" })
    )?.trim();
    if (resolvedEnv) return resolvedEnv;
    const processKey = process.env.AI_GATEWAY_API_KEY?.trim();
    if (processKey) return processKey;
    return null;
  }

  async function primaryHostId(): Promise<string | null> {
    const config = await bb.sdk.system.config();
    return config.primaryHostId;
  }

  bb.experimental_aiServices.register({
    id: SERVICE_ID,
    displayName: SERVICE_DISPLAY_NAME,
    async complete(prompt, { signal }) {
      const configured = await settings.get();
      const parsedModel = gatewayModelIdSchema.safeParse(configured.model);
      if (!parsedModel.success) {
        throw new Error(
          parsedModel.error.issues[0]?.message ?? "Invalid AI Gateway model ID.",
        );
      }

      const reasoningEffort = parseReasoningEffort(configured.reasoningEffort);
      const serverKey = await resolveServerApiKey(configured.apiKey);
      if (serverKey !== null) {
        return completeWithGateway({
          apiKey: serverKey,
          model: parsedModel.data,
          prompt,
          reasoningEffort,
          signal,
        });
      }

      const hostId = await primaryHostId();
      if (hostId === null) {
        throw new Error(NO_PRIMARY_HOST_MESSAGE);
      }

      const result = await host.call(
        "complete",
        {
          model: parsedModel.data,
          prompt,
          reasoningEffort,
          timeoutMs: HOST_COMPLETE_TIMEOUT_MS,
        },
        {
          hostId,
          signal,
          timeoutMs: HOST_COMPLETE_TIMEOUT_MS + HOST_RPC_GRACE_MS,
        },
      );
      if (!result.ok) {
        throw new Error(
          sanitizeErrorMessage(result.message) ||
            "Vercel AI Gateway completion failed.",
        );
      }
      return result.text;
    },
    async transcribe(audio, { signal, hint }) {
      if (audio.size === 0) {
        throw new Error("Audio recording must not be empty.");
      }
      if (audio.size > MAX_AUDIO_BYTES) {
        throw new Error(
          `Recordings over ${MAX_AUDIO_BYTES / (1024 * 1024)} MiB are too large to transcribe.`,
        );
      }

      const configured = await settings.get();
      const parsedModel = gatewayModelIdSchema.safeParse(
        configured.transcriptionModel,
      );
      if (!parsedModel.success) {
        throw new Error(
          parsedModel.error.issues[0]?.message ??
            "Invalid AI Gateway transcription model ID.",
        );
      }

      const audioBase64 = Buffer.from(await audio.arrayBuffer()).toString(
        "base64",
      );
      const mediaType = normalizeAudioMediaType(audio.type, audio.name);
      const boundedHint = hint?.trim().slice(0, MAX_HINT_CHARS) || null;

      const serverKey = await resolveServerApiKey(configured.apiKey);
      if (serverKey !== null) {
        return transcribeWithGateway({
          apiKey: serverKey,
          model: parsedModel.data,
          audioBase64,
          mediaType,
          hint: boundedHint,
          signal,
        });
      }

      const hostId = await primaryHostId();
      if (hostId === null) {
        throw new Error(NO_PRIMARY_HOST_MESSAGE);
      }

      const result = await host.call(
        "transcribe",
        {
          model: parsedModel.data,
          audioBase64,
          mediaType,
          hint: boundedHint,
          timeoutMs: HOST_TRANSCRIBE_TIMEOUT_MS,
        },
        {
          hostId,
          signal,
          timeoutMs: HOST_TRANSCRIBE_TIMEOUT_MS + HOST_RPC_GRACE_MS,
        },
      );
      if (!result.ok) {
        throw new Error(
          sanitizeErrorMessage(result.message) ||
            "Vercel AI Gateway transcription failed.",
        );
      }
      return result.text;
    },
    async status() {
      const configured = await settings.get();
      const parsedModel = gatewayModelIdSchema.safeParse(configured.model);
      if (!parsedModel.success) {
        return {
          ready: false,
          message:
            parsedModel.error.issues[0]?.message ??
            "Invalid AI Gateway model ID.",
        };
      }
      const parsedTranscriptionModel = gatewayModelIdSchema.safeParse(
        configured.transcriptionModel,
      );
      if (!parsedTranscriptionModel.success) {
        return {
          ready: false,
          message:
            parsedTranscriptionModel.error.issues[0]?.message ??
            "Invalid AI Gateway transcription model ID.",
        };
      }

      const serverKey = await resolveServerApiKey(configured.apiKey);
      if (serverKey !== null) {
        return { ready: true };
      }

      const hostId = await primaryHostId();
      if (hostId === null) {
        return { ready: false, message: NO_PRIMARY_HOST_MESSAGE };
      }
      return host.call(
        "status",
        {},
        { hostId, timeoutMs: HOST_STATUS_TIMEOUT_MS },
      );
    },
  });
}
