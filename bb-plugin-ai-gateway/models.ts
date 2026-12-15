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

export const DEFAULT_MODEL = "google/gemini-2.5-flash-lite";
export const DEFAULT_TRANSCRIPTION_MODEL = "openai/gpt-4o-mini-transcribe";
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "default";

export const RECOMMENDED_TEXT_MODELS: readonly ModelCatalogItem[] = [
  {
    id: "google/gemini-2.5-flash-lite",
    name: "Gemini 2.5 Flash Lite",
    owner: "google",
  },
  {
    id: "google/gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
    owner: "google",
  },
  {
    id: "openai/gpt-4.1-nano",
    name: "GPT-4.1 nano",
    owner: "openai",
  },
  {
    id: "openai/gpt-4.1-mini",
    name: "GPT-4.1 mini",
    owner: "openai",
  },
  {
    id: "anthropic/claude-haiku-4.5",
    name: "Claude Haiku 4.5",
    owner: "anthropic",
  },
];

export const RECOMMENDED_TRANSCRIPTION_MODELS: readonly ModelCatalogItem[] = [
  {
    id: "openai/gpt-4o-mini-transcribe",
    name: "GPT-4o mini Transcribe",
    owner: "openai",
  },
  {
    id: "openai/gpt-4o-transcribe",
    name: "GPT-4o Transcribe",
    owner: "openai",
  },
  {
    id: "openai/whisper-1",
    name: "Whisper",
    owner: "openai",
  },
  {
    id: "elevenlabs/scribe-v2",
    name: "Scribe v2",
    owner: "elevenlabs",
  },
  {
    id: "assemblyai/universal-2",
    name: "Universal-2",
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
      if (STREAMING_ONLY_TRANSCRIPTION_PATTERN.test(id)) continue;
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
