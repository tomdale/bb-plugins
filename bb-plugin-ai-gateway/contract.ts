import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  gatewayModelIdSchema,
  modelCatalogItemSchema,
  modelConfigSchema,
  modelTaskSchema,
  reasoningEffortSchema,
} from "./models.js";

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

export const MAX_PROMPT_CHARS = 256 * 1024;
export const MAX_HOST_TIMEOUT_MS = 30_000;
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
export const MAX_AUDIO_BASE64_CHARS = Math.ceil(MAX_AUDIO_BYTES / 3) * 4;
export const MAX_HINT_CHARS = 4 * 1024;
export const MAX_TRANSCRIBE_TIMEOUT_MS = 70_000;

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
        prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
        reasoningEffort: reasoningEffortSchema,
        timeoutMs: z.number().int().positive().max(MAX_HOST_TIMEOUT_MS),
      })
      .strict(),
    output: hostTextOutputSchema,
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
