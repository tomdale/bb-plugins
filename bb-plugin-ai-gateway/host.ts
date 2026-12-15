import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract } from "./contract.js";
import {
  completeWithGateway,
  MISSING_KEY_MESSAGE,
  resolveHostGatewayKey,
  sanitizeErrorMessage,
} from "./gateway.js";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    status: async () => {
      const apiKey = await resolveHostGatewayKey();
      if (apiKey === null) {
        return { ready: false as const, message: MISSING_KEY_MESSAGE };
      }
      return { ready: true as const };
    },
    complete: async ({ model, prompt, reasoningEffort, timeoutMs }, context) => {
      const apiKey = await resolveHostGatewayKey();
      if (apiKey === null) {
        return { ok: false as const, message: MISSING_KEY_MESSAGE };
      }
      const signal = AbortSignal.any([
        context.signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      try {
        const text = await completeWithGateway({
          apiKey,
          model,
          prompt,
          reasoningEffort,
          signal,
        });
        return { ok: true as const, text };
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
  },
});
