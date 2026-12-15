import { z } from "zod";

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

export const reasoningEffortValues = [
  "default",
  "none",
  "minimal",
  "low",
] as const;

export type ReasoningEffort = (typeof reasoningEffortValues)[number];

export const reasoningEffortSchema = z.enum(reasoningEffortValues);

export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  default: "Provider default",
  none: "None",
  minimal: "Minimal",
  low: "Low",
};

export const modelTaskValues = ["text", "transcription"] as const;
export type ModelTask = (typeof modelTaskValues)[number];
export const modelTaskSchema = z.enum(modelTaskValues);

export const modelCatalogItemSchema = z
  .object({
    id: gatewayModelIdSchema,
    name: z.string().min(1).max(200),
    owner: z.string().min(1).max(100),
  })
  .strict();

export type ModelCatalogItem = z.infer<typeof modelCatalogItemSchema>;

export const modelConfigSchema = z
  .object({
    textModel: gatewayModelIdSchema,
    transcriptionModel: gatewayModelIdSchema,
    reasoningEffort: reasoningEffortSchema,
  })
  .strict();

export type ModelConfig = z.infer<typeof modelConfigSchema>;

export const DEFAULT_MODEL = "anthropic/claude-haiku-5.5";
export const DEFAULT_TRANSCRIPTION_MODEL = "openai/gpt-transcribe";
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "none";

export const RECOMMENDED_TEXT_MODELS: readonly ModelCatalogItem[] = [
  {
    id: "anthropic/claude-haiku-5.5",
    name: "Claude Haiku 5.5",
    owner: "anthropic",
  },
  {
    id: "openai/gpt-6-luna",
    name: "GPT-6 Luna",
    owner: "openai",
  },
  {
    id: "google/gemini-3.1-flash-lite",
    name: "Gemini 3.1 Flash Lite",
    owner: "google",
  },
  {
    id: "google/gemini-3.5-flash-lite",
    name: "Gemini 3.5 Flash Lite",
    owner: "google",
  },
];

export const RECOMMENDED_TRANSCRIPTION_MODELS: readonly ModelCatalogItem[] = [
  {
    id: "openai/gpt-transcribe",
    name: "GPT Transcribe",
    owner: "openai",
  },
  {
    id: "google/gemini-transcribe-1",
    name: "Gemini Transcribe 1",
    owner: "google",
  },
  {
    id: "microsoft/mai-transcribe-2.5",
    name: "MAI-Transcribe-2.5",
    owner: "microsoft",
  },
  {
    id: "elevenlabs/scribe-v2",
    name: "Scribe v2",
    owner: "elevenlabs",
  },
  {
    id: "assemblyai/stt-3.7",
    name: "STT-3.7",
    owner: "assemblyai",
  },
];

export function recommendedModelsForTask(
  task: ModelTask,
): readonly ModelCatalogItem[] {
  return task === "text"
    ? RECOMMENDED_TEXT_MODELS
    : RECOMMENDED_TRANSCRIPTION_MODELS;
}

export function sanitizeStoredModelConfig(raw: unknown): ModelConfig {
  const record =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const textModel = gatewayModelIdSchema.safeParse(record.textModel);
  const transcriptionModel = gatewayModelIdSchema.safeParse(
    record.transcriptionModel,
  );
  const reasoningEffort = reasoningEffortSchema.safeParse(
    record.reasoningEffort,
  );
  return {
    textModel: textModel.success ? textModel.data : DEFAULT_MODEL,
    transcriptionModel: transcriptionModel.success
      ? transcriptionModel.data
      : DEFAULT_TRANSCRIPTION_MODEL,
    reasoningEffort: reasoningEffort.success
      ? reasoningEffort.data
      : DEFAULT_REASONING_EFFORT,
  };
}

const STREAMING_ONLY_TRANSCRIPTION_PATTERN =
  /(?:^|[-/])(realtime|live|streaming)(?:$|[-/])/i;
const STREAMING_ONLY_TRANSCRIPTION_IDS = new Set(["spacexai/grok-stt"]);

interface RawGatewayModel {
  id?: unknown;
  name?: unknown;
  owned_by?: unknown;
  type?: unknown;
  tags?: unknown;
  modalities?: unknown;
}

export function extractCompatibleCatalog(payload: unknown): {
  text: ModelCatalogItem[];
  transcription: ModelCatalogItem[];
} {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("data" in payload) ||
    !Array.isArray((payload as { data: unknown }).data)
  ) {
    throw new Error("Vercel AI Gateway returned an unexpected model catalog.");
  }

  const textMap = new Map<string, ModelCatalogItem>();
  const transcriptionMap = new Map<string, ModelCatalogItem>();

  for (const entry of (payload as { data: unknown[] }).data) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const raw = entry as RawGatewayModel;
    const parsedId = gatewayModelIdSchema.safeParse(raw.id);
    if (!parsedId.success) continue;
    const id = parsedId.data;
    const owner =
      typeof raw.owned_by === "string" && raw.owned_by.trim().length > 0
        ? raw.owned_by.trim().slice(0, 100)
        : id.split("/")[0]!;
    const name =
      typeof raw.name === "string" && raw.name.trim().length > 0
        ? raw.name.trim().slice(0, 200)
        : id;
    const item: ModelCatalogItem = { id, name, owner };

    if (raw.type === "language") {
      if (/-batch$/i.test(id)) continue;
      if (
        typeof raw.modalities === "object" &&
        raw.modalities !== null &&
        !Array.isArray(raw.modalities)
      ) {
        const modalities = raw.modalities as {
          input?: unknown;
          output?: unknown;
        };
        if (
          Array.isArray(modalities.input) &&
          !modalities.input.includes("text")
        ) {
          continue;
        }
        if (
          Array.isArray(modalities.output) &&
          !modalities.output.includes("text")
        ) {
          continue;
        }
      }
      textMap.set(id, item);
    } else if (raw.type === "transcription") {
      const tags = Array.isArray(raw.tags)
        ? raw.tags.filter((tag): tag is string => typeof tag === "string")
        : [];
      if (tags.includes("websocket-realtime")) continue;
      // Streaming-only models reject HTTP /v4/ai/transcription-model calls.
      if (
        STREAMING_ONLY_TRANSCRIPTION_PATTERN.test(id) ||
        STREAMING_ONLY_TRANSCRIPTION_IDS.has(id.toLowerCase())
      ) {
        continue;
      }
      transcriptionMap.set(id, item);
    }
  }

  const sortItems = (items: Iterable<ModelCatalogItem>): ModelCatalogItem[] =>
    [...items].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );

  return {
    text: sortItems(textMap.values()),
    transcription: sortItems(transcriptionMap.values()),
  };
}

export function filterModelsByQuery(
  models: readonly ModelCatalogItem[],
  query: string,
): ModelCatalogItem[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return [...models];
  return models.filter((model) => {
    const haystack = `${model.name} ${model.id} ${model.owner}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function displayModelLabel(
  modelId: string,
  recommended: readonly ModelCatalogItem[],
  knownNames: Readonly<Record<string, string>>,
): string {
  const fromRecommended = recommended.find((item) => item.id === modelId);
  if (fromRecommended) return fromRecommended.name;
  return knownNames[modelId] ?? modelId;
}
