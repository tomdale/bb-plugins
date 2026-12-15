import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const reasoningEffortValues = [
  "default",
  "none",
  "minimal",
  "low",
] as const;

export type ReasoningEffort = (typeof reasoningEffortValues)[number];

export const reasoningEffortSchema = z.enum(reasoningEffortValues);

export const GATEWAY_MODEL_ID_PATTERN =
  /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i;

export const gatewayModelIdSchema = z
  .string()
  .trim()
  .min(1, "Model ID is required")
  .max(200, "Model ID must be at most 200 characters")
  .refine(
    (value) => GATEWAY_MODEL_ID_PATTERN.test(value),
    "Use a Gateway model ID like provider/model",
  );

export const MAX_PROMPT_CHARS = 256 * 1024;
export const MAX_HOST_TIMEOUT_MS = 30_000;
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
export const MAX_AUDIO_BASE64_CHARS = Math.ceil(MAX_AUDIO_BYTES / 3) * 4;
export const MAX_HINT_CHARS = 4 * 1024;
export const MAX_TRANSCRIBE_TIMEOUT_MS = 70_000;

export const hostStatusOutputSchema = z.discriminatedUnion("ready", [
  z.object({ ready: z.literal(true) }).strict(),
  z.object({ ready: z.literal(false), message: z.string().min(1) }).strict(),
]);

export const hostTextOutputSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), text: z.string() }).strict(),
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
  status: {
    experimental_retryable: true,
    input: z.object({}).strict(),
    output: hostStatusOutputSchema,
  },
});
