import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  gatewayModelIdSchema,
  modelCatalogItemSchema,
  modelConfigSchema,
  modelTaskSchema,
  reasoningEffortSchema,
} from "./models.js";
import {
  chatMessageSchema,
  completionUsageSchema,
  credentialCheckSchema,
  credentialCheckStateSchema,
  credentialSourceIdSchema,
  embeddingUsageSchema,
  MAX_SERVICE_AUDIO_BASE64_CHARS,
  MAX_SERVICE_AUDIO_BYTES,
  MAX_SERVICE_EMBEDDING_INPUTS,
  MAX_SERVICE_HINT_CHARS,
  MAX_SERVICE_MESSAGES,
  MAX_SERVICE_PROMPT_CHARS,
  MAX_SERVICE_SPEECH_CHARS,
  serviceTierSchema,
  speechOutputFormatSchema,
} from "./service-contract.js";

export {
  GATEWAY_MODEL_ID_PATTERN,
  gatewayModelIdSchema,
  modelCatalogItemSchema,
  modelConfigSchema,
  modelTaskSchema,
  modelTaskValues,
  reasoningEffortSchema,
  reasoningEffortValues,
  type ModelCatalogItem,
  type ModelConfig,
  type ModelTask,
  type ReasoningEffort,
} from "./models.js";

export {
  credentialCheckSchema,
  credentialCheckStateSchema,
  credentialSourceIdSchema,
  type ChatMessage,
  type CompletionUsage,
  type CredentialCheck,
  type CredentialCheckState,
  type CredentialSourceId,
  type EmbeddingUsage,
  type ServiceTier,
  type SpeechOutputFormat,
} from "./service-contract.js";

export const MAX_PROMPT_CHARS = MAX_SERVICE_PROMPT_CHARS;
export const MAX_HOST_TIMEOUT_MS = 60_000;
export const MAX_AUDIO_BYTES = MAX_SERVICE_AUDIO_BYTES;
export const MAX_AUDIO_BASE64_CHARS = MAX_SERVICE_AUDIO_BASE64_CHARS;
export const MAX_HINT_CHARS = MAX_SERVICE_HINT_CHARS;
export const MAX_TRANSCRIBE_TIMEOUT_MS = 70_000;

export const gatewayCreditsSchema = z
  .object({
    balanceUsd: z.number().nullable(),
    totalUsedUsd: z.number().nullable(),
  })
  .strict();
export type GatewayCredits = z.infer<typeof gatewayCreditsSchema>;

export const hostCredentialProbeSchema = z
  .object({
    location: z.string().min(1).max(400),
    state: credentialCheckStateSchema,
    found: z.boolean(),
    summary: z.string().min(1).max(120),
    detail: z.string().max(240).nullable(),
  })
  .strict();
export type HostCredentialProbe = z.infer<typeof hostCredentialProbeSchema>;

export const hostCredentialsInspectionSchema = z
  .object({
    piAuth: hostCredentialProbeSchema,
    envKey: hostCredentialProbeSchema,
  })
  .strict();
export type HostCredentialsInspection = z.infer<
  typeof hostCredentialsInspectionSchema
>;

export const credentialsInspectionSchema = z
  .object({
    ready: z.boolean(),
    activeSourceId: credentialSourceIdSchema.nullable(),
    checks: z.array(credentialCheckSchema).min(1),
  })
  .strict();
export type CredentialsInspection = z.infer<typeof credentialsInspectionSchema>;

export const hostStatusOutputSchema = z.discriminatedUnion("ready", [
  z.object({ ready: z.literal(true) }).strict(),
  z.object({ ready: z.literal(false), message: z.string().min(1) }).strict(),
]);

export const hostTextOutputSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), text: z.string() }).strict(),
  z.object({ ok: z.literal(false), message: z.string().min(1) }).strict(),
]);

export const hostCompleteOutputSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      model: gatewayModelIdSchema,
      text: z.string(),
      reasoning: z.string().nullable(),
      finishReason: z.string().nullable(),
      usage: completionUsageSchema,
    })
    .strict(),
  z.object({ ok: z.literal(false), message: z.string().min(1) }).strict(),
]);

export const hostSpeechOutputSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      model: gatewayModelIdSchema,
      mediaType: z.string().min(1).max(64),
      audioBase64: z.string().min(1),
    })
    .strict(),
  z.object({ ok: z.literal(false), message: z.string().min(1) }).strict(),
]);

export const hostEmbedOutputSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      model: gatewayModelIdSchema,
      vectors: z.array(z.array(z.number())),
      usage: embeddingUsageSchema,
    })
    .strict(),
  z.object({ ok: z.literal(false), message: z.string().min(1) }).strict(),
]);

export const hostCreditsOutputSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      credits: gatewayCreditsSchema.nullable(),
    })
    .strict(),
  z.object({ ok: z.literal(false), message: z.string().min(1) }).strict(),
]);

export const hostModelsOutputSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      text: z.array(modelCatalogItemSchema),
      transcription: z.array(modelCatalogItemSchema),
    })
    .strict(),
  z.object({ ok: z.literal(false), message: z.string().min(1) }).strict(),
]);

export const hostContract = defineRpcContract({
  complete: {
    input: z
      .object({
        model: gatewayModelIdSchema,
        prompt: z.string().min(1).max(MAX_PROMPT_CHARS).optional(),
        messages: z
          .array(chatMessageSchema)
          .min(1)
          .max(MAX_SERVICE_MESSAGES)
          .optional(),
        systemPrompt: z.string().min(1).max(MAX_PROMPT_CHARS).optional(),
        reasoningEffort: reasoningEffortSchema,
        maxTokens: z.number().int().min(1).max(16_384).optional(),
        outputSchema: z.record(z.string(), z.unknown()).optional(),
        schemaName: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,64}$/)
          .optional(),
        serviceTier: serviceTierSchema.optional(),
        timeoutMs: z.number().int().positive().max(MAX_HOST_TIMEOUT_MS),
      })
      .strict(),
    output: hostCompleteOutputSchema,
  },
  transcribe: {
    input: z
      .object({
        model: gatewayModelIdSchema,
        audioBase64: z.string().min(1).max(MAX_AUDIO_BASE64_CHARS),
        mediaType: z.string().min(1).max(128),
        hint: z.string().max(MAX_HINT_CHARS).nullable(),
        timeoutMs: z.number().int().positive().max(MAX_TRANSCRIBE_TIMEOUT_MS),
      })
      .strict(),
    output: hostTextOutputSchema,
  },
  speech: {
    input: z
      .object({
        model: gatewayModelIdSchema,
        text: z.string().min(1).max(MAX_SERVICE_SPEECH_CHARS),
        voice: z.string().min(1).max(120).optional(),
        speed: z.number().min(0.25).max(4).optional(),
        outputFormat: speechOutputFormatSchema,
        timeoutMs: z.number().int().positive().max(MAX_HOST_TIMEOUT_MS),
      })
      .strict(),
    output: hostSpeechOutputSchema,
  },
  embed: {
    input: z
      .object({
        model: gatewayModelIdSchema,
        inputs: z
          .array(z.string().min(1).max(MAX_PROMPT_CHARS))
          .min(1)
          .max(MAX_SERVICE_EMBEDDING_INPUTS),
        dimensions: z.number().int().min(1).max(16_384).optional(),
        timeoutMs: z.number().int().positive().max(MAX_HOST_TIMEOUT_MS),
      })
      .strict(),
    output: hostEmbedOutputSchema,
  },
  credits: {
    experimental_retryable: true,
    input: z
      .object({
        timeoutMs: z.number().int().positive().max(MAX_HOST_TIMEOUT_MS),
      })
      .strict(),
    output: hostCreditsOutputSchema,
  },
  listModels: {
    experimental_retryable: true,
    input: z
      .object({
        timeoutMs: z.number().int().positive().max(MAX_HOST_TIMEOUT_MS),
      })
      .strict(),
    output: hostModelsOutputSchema,
  },
  inspectCredentials: {
    experimental_retryable: true,
    input: z.object({}).strict(),
    output: hostCredentialsInspectionSchema,
  },
  status: {
    experimental_retryable: true,
    input: z.object({}).strict(),
    output: hostStatusOutputSchema,
  },
});

export const rpcContract = defineRpcContract({
  getConfig: {
    input: z.object({}).strict(),
    output: modelConfigSchema,
    tags: () => ["config"],
  },
  setConfig: {
    input: z
      .object({
        textModel: gatewayModelIdSchema.optional(),
        transcriptionModel: gatewayModelIdSchema.optional(),
        reasoningEffort: reasoningEffortSchema.optional(),
      })
      .strict(),
    output: modelConfigSchema,
  },
  listModels: {
    input: z
      .object({
        task: modelTaskSchema,
        refresh: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        models: z.array(modelCatalogItemSchema),
      })
      .strict(),
  },
  inspectCredentials: {
    input: z.object({}).strict(),
    output: credentialsInspectionSchema,
    tags: () => ["credentials"],
  },
});
