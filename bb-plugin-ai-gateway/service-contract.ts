import { defineRpcContract } from "@get-bb/plugin-sdk";
import { defineService, remote } from "@get-bb/plugin-sdk/next";
import { z } from "zod";
import {
  gatewayModelIdSchema,
  modelCatalogItemSchema,
  modelConfigSchema,
  modelTaskSchema,
  reasoningEffortSchema,
} from "./models.js";

export const AI_GATEWAY_SERVICE_NAMESPACE = "ai-gateway.v1";

export const MAX_SERVICE_PROMPT_CHARS = 256 * 1024;
export const MAX_SERVICE_MESSAGES = 128;
export const MAX_SERVICE_AUDIO_BYTES = 20 * 1024 * 1024;
export const MAX_SERVICE_AUDIO_BASE64_CHARS =
  Math.ceil(MAX_SERVICE_AUDIO_BYTES / 3) * 4;
export const MAX_SERVICE_HINT_CHARS = 4 * 1024;
export const MAX_SERVICE_SPEECH_CHARS = 4_000;
export const MAX_SERVICE_EMBEDDING_INPUTS = 2_048;

export const credentialSourceIdSchema = z.enum([
  "plugin-override",
  "bb-env",
  "server-env",
  "host-pi-auth",
  "host-env",
]);
export type CredentialSourceId = z.infer<typeof credentialSourceIdSchema>;

export const credentialCheckStateSchema = z.enum([
  "found",
  "missing",
  "skipped",
  "error",
]);
export type CredentialCheckState = z.infer<typeof credentialCheckStateSchema>;

export const credentialCheckSchema = z
  .object({
    id: credentialSourceIdSchema,
    label: z.string().min(1).max(120),
    location: z.string().min(1).max(400),
    state: credentialCheckStateSchema,
    found: z.boolean(),
    active: z.boolean(),
    summary: z.string().min(1).max(120),
    detail: z.string().max(240).nullable(),
  })
  .strict();
export type CredentialCheck = z.infer<typeof credentialCheckSchema>;

export const chatMessageSchema = z
  .object({
    role: z.enum(["system", "user", "assistant"]),
    content: z.string().min(1).max(MAX_SERVICE_PROMPT_CHARS),
  })
  .strict();
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export const serviceTierSchema = z.enum([
  "default",
  "fast",
  "priority",
  "flex",
]);
export type ServiceTier = z.infer<typeof serviceTierSchema>;

export const completionUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative().nullable(),
  })
  .strict();
export type CompletionUsage = z.infer<typeof completionUsageSchema>;

export const embeddingUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative().nullable(),
  })
  .strict();
export type EmbeddingUsage = z.infer<typeof embeddingUsageSchema>;

export const speechOutputFormatValues = [
  "mp3",
  "opus",
  "aac",
  "flac",
  "wav",
  "pcm",
] as const;
export const speechOutputFormatSchema = z.enum(speechOutputFormatValues);
export type SpeechOutputFormat = z.infer<typeof speechOutputFormatSchema>;

export const aiGatewayStatusInputSchema = z.object({}).strict();
export const aiGatewayStatusOutputSchema = z
  .object({
    ready: z.boolean(),
    activeSourceId: credentialSourceIdSchema.nullable(),
    activeSourceLabel: z.string().min(1).max(120).nullable(),
    defaults: modelConfigSchema,
    checks: z.array(credentialCheckSchema).min(1),
  })
  .strict();
export type AiGatewayStatus = z.infer<typeof aiGatewayStatusOutputSchema>;

export const aiGatewayListModelsInputSchema = z
  .object({
    task: modelTaskSchema,
    refresh: z.boolean().optional(),
  })
  .strict();
export const aiGatewayListModelsOutputSchema = z
  .object({
    models: z.array(modelCatalogItemSchema),
  })
  .strict();
export type AiGatewayListModelsResult = z.infer<
  typeof aiGatewayListModelsOutputSchema
>;

export const aiGatewayCompleteInputSchema = z
  .object({
    model: gatewayModelIdSchema.optional(),
    prompt: z.string().min(1).max(MAX_SERVICE_PROMPT_CHARS).optional(),
    messages: z.array(chatMessageSchema).min(1).max(MAX_SERVICE_MESSAGES).optional(),
    systemPrompt: z.string().min(1).max(MAX_SERVICE_PROMPT_CHARS).optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    maxTokens: z.number().int().min(1).max(16_384).optional(),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    schemaName: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/, "Schema name must match [A-Za-z0-9_-]{1,64}.")
      .optional(),
    serviceTier: serviceTierSchema.optional(),
  })
  .strict();
export type AiGatewayCompleteInput = z.infer<
  typeof aiGatewayCompleteInputSchema
>;

export const aiGatewayCompleteOutputSchema = z
  .object({
    model: gatewayModelIdSchema,
    text: z.string(),
    reasoning: z.string().nullable(),
    finishReason: z.string().nullable(),
    usage: completionUsageSchema,
  })
  .strict();
export type AiGatewayCompleteResult = z.infer<
  typeof aiGatewayCompleteOutputSchema
>;

export const aiGatewayTranscribeInputSchema = z
  .object({
    audioBase64: z.string().min(1).max(MAX_SERVICE_AUDIO_BASE64_CHARS),
    mediaType: z.string().min(1).max(128),
    model: gatewayModelIdSchema.optional(),
    hint: z.string().max(MAX_SERVICE_HINT_CHARS).optional(),
  })
  .strict();
export type AiGatewayTranscribeInput = z.infer<
  typeof aiGatewayTranscribeInputSchema
>;

export const aiGatewayTranscribeOutputSchema = z
  .object({
    model: gatewayModelIdSchema,
    text: z.string(),
  })
  .strict();
export type AiGatewayTranscribeResult = z.infer<
  typeof aiGatewayTranscribeOutputSchema
>;

export const aiGatewaySpeechInputSchema = z
  .object({
    text: z.string().min(1).max(MAX_SERVICE_SPEECH_CHARS),
    model: gatewayModelIdSchema.optional(),
    voice: z.string().min(1).max(120).optional(),
    speed: z.number().min(0.25).max(4).optional(),
    outputFormat: speechOutputFormatSchema.optional(),
  })
  .strict();
export type AiGatewaySpeechInput = z.infer<typeof aiGatewaySpeechInputSchema>;

export const aiGatewaySpeechOutputSchema = z
  .object({
    model: gatewayModelIdSchema,
    mediaType: z.string().min(1).max(64),
    audioBase64: z.string().min(1),
  })
  .strict();
export type AiGatewaySpeechResult = z.infer<typeof aiGatewaySpeechOutputSchema>;

export const aiGatewayEmbedInputSchema = z
  .object({
    model: gatewayModelIdSchema,
    inputs: z
      .array(z.string().min(1).max(MAX_SERVICE_PROMPT_CHARS))
      .min(1)
      .max(MAX_SERVICE_EMBEDDING_INPUTS),
    dimensions: z.number().int().min(1).max(16_384).optional(),
  })
  .strict();
export type AiGatewayEmbedInput = z.infer<typeof aiGatewayEmbedInputSchema>;

export const aiGatewayEmbedOutputSchema = z
  .object({
    model: gatewayModelIdSchema,
    vectors: z.array(z.array(z.number())),
    usage: embeddingUsageSchema,
  })
  .strict();
export type AiGatewayEmbedResult = z.infer<typeof aiGatewayEmbedOutputSchema>;

export const aiGatewayServiceMethods = {
  status: `${AI_GATEWAY_SERVICE_NAMESPACE}.status`,
  listModels: `${AI_GATEWAY_SERVICE_NAMESPACE}.listModels`,
  complete: `${AI_GATEWAY_SERVICE_NAMESPACE}.complete`,
  transcribe: `${AI_GATEWAY_SERVICE_NAMESPACE}.transcribe`,
  speech: `${AI_GATEWAY_SERVICE_NAMESPACE}.speech`,
  embed: `${AI_GATEWAY_SERVICE_NAMESPACE}.embed`,
} as const;

export const aiGatewayV1RpcContract = defineRpcContract({
  [aiGatewayServiceMethods.status]: {
    experimental_description:
      "Report Vercel AI Gateway credential discovery status, active key source, and default model configuration without exposing secrets.",
    input: aiGatewayStatusInputSchema,
    output: aiGatewayStatusOutputSchema,
  },
  [aiGatewayServiceMethods.listModels]: {
    experimental_description:
      "List compatible Vercel AI Gateway text or transcription models.",
    input: aiGatewayListModelsInputSchema,
    output: aiGatewayListModelsOutputSchema,
  },
  [aiGatewayServiceMethods.complete]: {
    experimental_description:
      "Run a text or structured-JSON completion through Vercel AI Gateway using configured credentials.",
    input: aiGatewayCompleteInputSchema,
    output: aiGatewayCompleteOutputSchema,
  },
  [aiGatewayServiceMethods.transcribe]: {
    experimental_description:
      "Transcribe base64-encoded audio through Vercel AI Gateway.",
    input: aiGatewayTranscribeInputSchema,
    output: aiGatewayTranscribeOutputSchema,
  },
  [aiGatewayServiceMethods.speech]: {
    experimental_description:
      "Synthesize speech audio through Vercel AI Gateway (/v4/ai/speech-model).",
    input: aiGatewaySpeechInputSchema,
    output: aiGatewaySpeechOutputSchema,
  },
  [aiGatewayServiceMethods.embed]: {
    experimental_description:
      "Generate vector embeddings through Vercel AI Gateway (/v1/embeddings).",
    input: aiGatewayEmbedInputSchema,
    output: aiGatewayEmbedOutputSchema,
  },
});

/**
 * Discovery-ready `@get-bb/plugin-sdk/next` service declaration matching the
 * wire methods registered by `ai-gateway`. Consumers can call
 * `ctx.discover(aiGatewayV1Service, { by: "status" })`.
 */
export const aiGatewayV1Service = defineService(AI_GATEWAY_SERVICE_NAMESPACE, {
  status: remote({
    input: aiGatewayStatusInputSchema,
    output: aiGatewayStatusOutputSchema,
  }),
  listModels: remote({
    input: aiGatewayListModelsInputSchema,
    output: aiGatewayListModelsOutputSchema,
  }),
  complete: remote({
    input: aiGatewayCompleteInputSchema,
    output: aiGatewayCompleteOutputSchema,
  }),
  transcribe: remote({
    input: aiGatewayTranscribeInputSchema,
    output: aiGatewayTranscribeOutputSchema,
  }),
  speech: remote({
    input: aiGatewaySpeechInputSchema,
    output: aiGatewaySpeechOutputSchema,
  }),
  embed: remote({
    input: aiGatewayEmbedInputSchema,
    output: aiGatewayEmbedOutputSchema,
  }),
});
