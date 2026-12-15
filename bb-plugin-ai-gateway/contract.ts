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

export const hostStatusOutputSchema = z.discriminatedUnion("ready", [
  z.object({ ready: z.literal(true) }).strict(),
  z.object({ ready: z.literal(false), message: z.string().min(1) }).strict(),
]);

export const hostCompleteOutputSchema = z.discriminatedUnion("ok", [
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
    output: hostCompleteOutputSchema,
  },
  status: {
    experimental_retryable: true,
    input: z.object({}).strict(),
    output: hostStatusOutputSchema,
  },
});
