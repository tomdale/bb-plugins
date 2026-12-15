import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  hostContract,
  MAX_AUDIO_BYTES,
  MAX_HINT_CHARS,
  rpcContract,
  type ModelCatalogItem,
  type ModelConfig,
} from "./contract.js";
import {
  completeWithGateway,
  fetchGatewayModelCatalog,
  normalizeAudioMediaType,
  sanitizeErrorMessage,
  transcribeWithGateway,
} from "./gateway.js";
import { sanitizeStoredModelConfig } from "./models.js";

const SERVICE_ID = "ai-gateway";
const SERVICE_DISPLAY_NAME = "Vercel AI Gateway";
const CONFIG_KV_KEY = "config";
const HOST_COMPLETE_TIMEOUT_MS = 8_000;
const HOST_TRANSCRIBE_TIMEOUT_MS = 65_000;
const HOST_MODELS_TIMEOUT_MS = 10_000;
const HOST_RPC_GRACE_MS = 2_000;
const HOST_STATUS_TIMEOUT_MS = 5_000;
const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

const NO_PRIMARY_HOST_MESSAGE =
  "Add an API key in Vercel AI Gateway plugin settings or connect a primary machine with Pi AI Gateway credentials.";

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

interface CachedCatalog {
  fetchedAt: number;
  text: ModelCatalogItem[];
  transcription: ModelCatalogItem[];
}

export default async function plugin(bb: BbPluginApi) {
  const resolveEnvironmentKey = environmentKeyResolver(bb);
  const host = bb.hosts.experimental_client({ contract: hostContract });
  let cachedCatalog: CachedCatalog | null = null;

  const settings = bb.settings.define({
    apiKey: {
      type: "string",
      label: "API key override",
      description:
        "Optional server-side Vercel AI Gateway key. Leave blank to use Pi's vercel-ai-gateway key or AI_GATEWAY_API_KEY on the primary machine.",
      secret: true,
    },
  });

  settings.onChange(() => {
    cachedCatalog = null;
  });

  async function readConfig(): Promise<ModelConfig> {
    const stored = await bb.storage.kv.get<unknown>(CONFIG_KV_KEY);
    return sanitizeStoredModelConfig(stored);
  }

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

  async function loadCatalog(
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<CachedCatalog> {
    const now = Date.now();
    if (
      !refresh &&
      cachedCatalog !== null &&
      now - cachedCatalog.fetchedAt <= CATALOG_CACHE_TTL_MS
    ) {
      return cachedCatalog;
    }

    const { apiKey } = await settings.get();
    const serverKey = await resolveServerApiKey(apiKey);
    if (serverKey !== null) {
      const catalog = await fetchGatewayModelCatalog({
        apiKey: serverKey,
        signal,
      });
      cachedCatalog = { fetchedAt: Date.now(), ...catalog };
      return cachedCatalog;
    }

    const hostId = await primaryHostId();
    if (hostId !== null) {
      const result = await host.call(
        "listModels",
        { timeoutMs: HOST_MODELS_TIMEOUT_MS },
        {
          hostId,
          signal,
          timeoutMs: HOST_MODELS_TIMEOUT_MS + HOST_RPC_GRACE_MS,
        },
      );
      if (!result.ok) {
        throw new Error(
          sanitizeErrorMessage(result.message) ||
            "Could not load Vercel AI Gateway models.",
        );
      }
      cachedCatalog = {
        fetchedAt: Date.now(),
        text: result.text,
        transcription: result.transcription,
      };
      return cachedCatalog;
    }

    const catalog = await fetchGatewayModelCatalog({ signal });
    cachedCatalog = { fetchedAt: Date.now(), ...catalog };
    return cachedCatalog;
  }

  bb.rpc.register(rpcContract, {
    getConfig: async () => readConfig(),
    setConfig: async (patch) => {
      const current = await readConfig();
      const next: ModelConfig = {
        textModel: patch.textModel ?? current.textModel,
        transcriptionModel:
          patch.transcriptionModel ?? current.transcriptionModel,
        reasoningEffort: patch.reasoningEffort ?? current.reasoningEffort,
      };
      await bb.storage.kv.set(CONFIG_KV_KEY, next);
      bb.rpc.experimental_invalidate(["config"]);
      return next;
    },
    listModels: async ({ task, refresh }, context) => {
      const catalog = await loadCatalog(
        refresh === true,
        context.experimental_signal,
      );
      return {
        models: task === "text" ? catalog.text : catalog.transcription,
      };
    },
  });

  bb.experimental_aiServices.register({
    id: SERVICE_ID,
    displayName: SERVICE_DISPLAY_NAME,
    async complete(prompt, { signal }) {
      const [config, { apiKey }] = await Promise.all([
        readConfig(),
        settings.get(),
      ]);

      const serverKey = await resolveServerApiKey(apiKey);
      if (serverKey !== null) {
        return completeWithGateway({
          apiKey: serverKey,
          model: config.textModel,
          prompt,
          reasoningEffort: config.reasoningEffort,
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
          model: config.textModel,
          prompt,
          reasoningEffort: config.reasoningEffort,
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

      const [config, { apiKey }] = await Promise.all([
        readConfig(),
        settings.get(),
      ]);
      const audioBase64 = Buffer.from(await audio.arrayBuffer()).toString(
        "base64",
      );
      const mediaType = normalizeAudioMediaType(audio.type, audio.name);
      const boundedHint = hint?.trim().slice(0, MAX_HINT_CHARS) || null;

      const serverKey = await resolveServerApiKey(apiKey);
      if (serverKey !== null) {
        return transcribeWithGateway({
          apiKey: serverKey,
          model: config.transcriptionModel,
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
          model: config.transcriptionModel,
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
      const { apiKey } = await settings.get();
      const serverKey = await resolveServerApiKey(apiKey);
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
