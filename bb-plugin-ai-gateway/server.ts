import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  hostContract,
  MAX_AUDIO_BYTES,
  MAX_HINT_CHARS,
  rpcContract,
  type CredentialCheck,
  type CredentialsInspection,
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
    bb.rpc.experimental_invalidate(["credentials"]);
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

  async function inspectCredentials(
    signal?: AbortSignal,
  ): Promise<CredentialsInspection> {
    const { apiKey } = await settings.get();
    const checks: Omit<CredentialCheck, "active">[] = [];

    const hasOverride = Boolean(apiKey?.trim());
    checks.push({
      id: "plugin-override",
      label: "API key override",
      location: "Plugin settings",
      state: hasOverride ? "found" : "missing",
      found: hasOverride,
      summary: hasOverride ? "Found" : "Not set",
      detail: null,
    });

    if (resolveEnvironmentKey !== null) {
      let hasBbEnv = false;
      let bbEnvError: string | null = null;
      try {
        hasBbEnv = Boolean(
          (await resolveEnvironmentKey({ scope: "global" }))?.trim(),
        );
      } catch (error) {
        bbEnvError =
          error instanceof Error
            ? sanitizeErrorMessage(error.message) || "Could not read variable."
            : "Could not read variable.";
      }
      checks.push({
        id: "bb-env",
        label: "BB AI_GATEWAY_API_KEY",
        location: "BB environment variables (global)",
        state: bbEnvError ? "error" : hasBbEnv ? "found" : "missing",
        found: hasBbEnv,
        summary: bbEnvError ? "Error" : hasBbEnv ? "Found" : "Not set",
        detail: bbEnvError,
      });
    }

    const hasServerEnv = Boolean(process.env.AI_GATEWAY_API_KEY?.trim());
    checks.push({
      id: "server-env",
      label: "Server AI_GATEWAY_API_KEY",
      location: "BB server process environment",
      state: hasServerEnv ? "found" : "missing",
      found: hasServerEnv,
      summary: hasServerEnv ? "Found" : "Not set",
      detail: null,
    });

    const hostId = await primaryHostId();
    if (hostId === null) {
      checks.push(
        {
          id: "host-pi-auth",
          label: "Pi auth file",
          location: "~/.pi/agent/auth.json",
          state: "skipped",
          found: false,
          summary: "No machine",
          detail: "No primary machine is connected.",
        },
        {
          id: "host-env",
          label: "Host AI_GATEWAY_API_KEY",
          location: "Primary machine environment",
          state: "skipped",
          found: false,
          summary: "No machine",
          detail: "No primary machine is connected.",
        },
      );
    } else {
      try {
        const hostReport = await host.call(
          "inspectCredentials",
          {},
          { hostId, signal, timeoutMs: HOST_STATUS_TIMEOUT_MS },
        );
        checks.push(
          {
            id: "host-pi-auth",
            label: "Pi auth file",
            ...hostReport.piAuth,
          },
          {
            id: "host-env",
            label: "Host AI_GATEWAY_API_KEY",
            ...hostReport.envKey,
          },
        );
      } catch (error) {
        const detail =
          error instanceof Error
            ? sanitizeErrorMessage(error.message) ||
              "Could not reach the primary machine."
            : "Could not reach the primary machine.";
        checks.push(
          {
            id: "host-pi-auth",
            label: "Pi auth file",
            location: "~/.pi/agent/auth.json",
            state: "error",
            found: false,
            summary: "Unreachable",
            detail,
          },
          {
            id: "host-env",
            label: "Host AI_GATEWAY_API_KEY",
            location: "Primary machine environment",
            state: "error",
            found: false,
            summary: "Unreachable",
            detail,
          },
        );
      }
    }

    let activeSourceId: CredentialsInspection["activeSourceId"] = null;
    const resolvedChecks: CredentialCheck[] = checks.map((check) => {
      const active = activeSourceId === null && check.found;
      if (active) activeSourceId = check.id;
      return { ...check, active };
    });

    return {
      ready: activeSourceId !== null,
      activeSourceId,
      checks: resolvedChecks,
    };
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
    inspectCredentials: async (_input, context) =>
      inspectCredentials(context.experimental_signal),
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
