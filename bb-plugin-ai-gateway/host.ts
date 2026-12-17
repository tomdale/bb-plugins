import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract } from "./contract.js";
import {
  embedWithGateway,
  fetchGatewayCredits,
  fetchGatewayModelCatalog,
  inspectHostGatewayCredentials,
  MISSING_KEY_MESSAGE,
  requestGatewayCompletion,
  resolveHostGatewayKey,
  sanitizeErrorMessage,
  synthesizeSpeechWithGateway,
  transcribeWithGateway,
} from "./gateway.js";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    inspectCredentials: async () => inspectHostGatewayCredentials(),
    status: async () => {
      const apiKey = await resolveHostGatewayKey();
      if (apiKey === null) {
        return { ready: false as const, message: MISSING_KEY_MESSAGE };
      }
      return { ready: true as const };
    },
    complete: async (
      {
        model,
        prompt,
        messages,
        systemPrompt,
        reasoningEffort,
        maxTokens,
        outputSchema,
        schemaName,
        serviceTier,
        timeoutMs,
      },
      context,
    ) => {
      const apiKey = await resolveHostGatewayKey();
      if (apiKey === null) {
        return { ok: false as const, message: MISSING_KEY_MESSAGE };
      }
      const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      try {
        const result = await requestGatewayCompletion({
          apiKey,
          model,
          prompt,
          messages,
          systemPrompt,
          reasoningEffort,
          maxTokens,
          outputSchema,
          schemaName,
          serviceTier,
          signal,
        });
        return { ok: true as const, ...result };
      } catch (error) {
        const raw =
          error instanceof Error
            ? error.message
            : "Vercel AI Gateway completion failed.";
        const message =
          sanitizeErrorMessage(raw, apiKey) ||
          "Vercel AI Gateway completion failed.";
        return { ok: false as const, message };
      }
    },
    transcribe: async (
      { model, audioBase64, mediaType, hint, timeoutMs },
      context,
    ) => {
      const apiKey = await resolveHostGatewayKey();
      if (apiKey === null) {
        return { ok: false as const, message: MISSING_KEY_MESSAGE };
      }
      const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      try {
        const text = await transcribeWithGateway({
          apiKey,
          model,
          audioBase64,
          mediaType,
          hint,
          signal,
        });
        return { ok: true as const, text };
      } catch (error) {
        const raw =
          error instanceof Error
            ? error.message
            : "Vercel AI Gateway transcription failed.";
        const message =
          sanitizeErrorMessage(raw, apiKey) ||
          "Vercel AI Gateway transcription failed.";
        return { ok: false as const, message };
      }
    },
    speech: async (
      { model, text, voice, speed, outputFormat, timeoutMs },
      context,
    ) => {
      const apiKey = await resolveHostGatewayKey();
      if (apiKey === null) {
        return { ok: false as const, message: MISSING_KEY_MESSAGE };
      }
      const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      try {
        const result = await synthesizeSpeechWithGateway({
          apiKey,
          model,
          text,
          voice,
          speed,
          outputFormat,
          signal,
        });
        return { ok: true as const, ...result };
      } catch (error) {
        const raw =
          error instanceof Error
            ? error.message
            : "Vercel AI Gateway speech request failed.";
        const message =
          sanitizeErrorMessage(raw, apiKey) ||
          "Vercel AI Gateway speech request failed.";
        return { ok: false as const, message };
      }
    },
    embed: async ({ model, inputs, dimensions, timeoutMs }, context) => {
      const apiKey = await resolveHostGatewayKey();
      if (apiKey === null) {
        return { ok: false as const, message: MISSING_KEY_MESSAGE };
      }
      const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      try {
        const result = await embedWithGateway({
          apiKey,
          model,
          inputs,
          dimensions,
          signal,
        });
        return { ok: true as const, ...result };
      } catch (error) {
        const raw =
          error instanceof Error
            ? error.message
            : "Vercel AI Gateway embeddings request failed.";
        const message =
          sanitizeErrorMessage(raw, apiKey) ||
          "Vercel AI Gateway embeddings request failed.";
        return { ok: false as const, message };
      }
    },
    credits: async ({ timeoutMs }, context) => {
      const apiKey = await resolveHostGatewayKey();
      if (apiKey === null) {
        return { ok: true as const, credits: null };
      }
      const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      try {
        const credits = await fetchGatewayCredits({ apiKey, signal });
        return { ok: true as const, credits };
      } catch (error) {
        const raw =
          error instanceof Error
            ? error.message
            : "Could not inspect Vercel AI Gateway credits.";
        const message =
          sanitizeErrorMessage(raw, apiKey) ||
          "Could not inspect Vercel AI Gateway credits.";
        return { ok: false as const, message };
      }
    },
    listModels: async ({ timeoutMs }, context) => {
      const apiKey = await resolveHostGatewayKey();
      const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      try {
        const catalog = await fetchGatewayModelCatalog({ apiKey, signal });
        return {
          ok: true as const,
          text: catalog.text,
          transcription: catalog.transcription,
        };
      } catch (error) {
        const raw =
          error instanceof Error
            ? error.message
            : "Could not load Vercel AI Gateway models.";
        const message =
          sanitizeErrorMessage(raw, apiKey ?? undefined) ||
          "Could not load Vercel AI Gateway models.";
        return { ok: false as const, message };
      }
    },
  },
});
