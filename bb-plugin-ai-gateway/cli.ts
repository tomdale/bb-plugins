import {
  cliCommand,
  defineCli,
  PluginCliError,
} from "@get-bb/plugin-sdk";
import {
  gatewayModelIdSchema,
  type GatewayCredits,
  type ModelCatalogItem,
  type ModelTask,
} from "./contract.js";
import {
  filterModelsByQuery,
  REASONING_EFFORT_LABELS,
  recommendedModelsForTask,
} from "./models.js";
import type {
  AiGatewayCompleteInput,
  AiGatewayCompleteResult,
  AiGatewayStatus,
} from "./service-contract.js";

export interface AiGatewayCliHandlers {
  getStatus: (signal?: AbortSignal) => Promise<AiGatewayStatus>;
  listModels: (
    task: ModelTask,
    refresh: boolean,
    signal?: AbortSignal,
  ) => Promise<ModelCatalogItem[]>;
  complete: (
    input: AiGatewayCompleteInput,
    signal?: AbortSignal,
  ) => Promise<AiGatewayCompleteResult>;
  getCredits: (signal?: AbortSignal) => Promise<GatewayCredits | null>;
}

const CONNECTION_TEST_PROMPT = "Reply with the single word ok.";
const CONNECTION_TEST_MAX_TOKENS = 16;

function formatUsd(amount: number): string {
  if (amount >= 0.01) return `$${amount.toFixed(2)}`;
  if (amount === 0) return "$0.00";
  return `$${amount.toFixed(6)}`;
}

function formatStatusText(status: AiGatewayStatus): string {
  const activeCheck =
    status.checks.find((check) => check.active) ?? null;
  const lines: string[] = [
    `Status: ${status.ready ? "Ready" : "Not ready"}`,
    `Active key source: ${
      activeCheck
        ? `${activeCheck.label} (${activeCheck.location})`
        : "None found"
    }`,
    `Text completions: ${status.defaults.textModel} (reasoning: ${REASONING_EFFORT_LABELS[status.defaults.reasoningEffort]})`,
    `Voice input: ${status.defaults.transcriptionModel}`,
    "",
    "Sources (precedence order):",
  ];
  for (const check of status.checks) {
    const tag = check.active
      ? "in use"
      : check.found
        ? "available"
        : check.summary.toLowerCase();
    const detail = check.detail ? ` — ${check.detail}` : "";
    lines.push(`  ${check.label} (${check.location}): ${tag}${detail}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatModelsText(
  task: ModelTask,
  models: readonly ModelCatalogItem[],
  selectedModelId: string,
  recommendedOnly: boolean,
): string {
  if (models.length === 0) {
    return `No matching ${task} models.\n`;
  }
  const heading = recommendedOnly
    ? `Recommended ${task} models (${models.length}):`
    : `Compatible ${task} models (${models.length}):`;
  const lines = [heading];
  for (const model of models) {
    const marker = model.id === selectedModelId ? "*" : " ";
    lines.push(`${marker} ${model.id}  ${model.name}`);
  }
  return `${lines.join("\n")}\n`;
}

export function createAiGatewayCli(handlers: AiGatewayCliHandlers) {
  return defineCli({
    name: "ai-gateway",
    summary:
      "Inspect Vercel AI Gateway credentials, list compatible models, and test live connectivity",
    commands: {
      status: cliCommand({
        summary:
          "Show resolved API key source, default models, and ordered credential checks",
        options: {
          json: {
            type: "boolean",
            description: "Emit machine-readable JSON",
          },
        },
        async run(input, ctx) {
          const status = await handlers.getStatus(ctx.signal);
          if (input.options.json) {
            return {
              exitCode: 0,
              stdout: `${JSON.stringify({ ok: true, ...status }, null, 2)}\n`,
            };
          }
          return {
            exitCode: 0,
            stdout: formatStatusText(status),
          };
        },
      }),
      models: cliCommand({
        summary:
          "List compatible Vercel AI Gateway text or transcription models",
        options: {
          task: {
            type: "enum",
            values: ["text", "transcription"],
            default: "text",
            aliases: ["type"],
            description: "Model task: text or transcription (default: text)",
          },
          query: {
            type: "string",
            aliases: ["search", "filter"],
            description: "Filter models by name, model ID, or provider",
          },
          recommended: {
            type: "boolean",
            aliases: ["curated"],
            description:
              "Show only the built-in recommended models without fetching the live catalog",
          },
          refresh: {
            type: "boolean",
            description: "Bypass the cached model catalog and fetch fresh data",
          },
          json: {
            type: "boolean",
            description: "Emit machine-readable JSON",
          },
        },
        async run(input, ctx) {
          const task: ModelTask = input.options.task;
          const [status, rawModels] = await Promise.all([
            handlers.getStatus(ctx.signal),
            input.options.recommended
              ? Promise.resolve(recommendedModelsForTask(task))
              : handlers.listModels(
                  task,
                  Boolean(input.options.refresh),
                  ctx.signal,
                ),
          ]);
          const selectedModelId =
            task === "text"
              ? status.defaults.textModel
              : status.defaults.transcriptionModel;
          const models = input.options.query
            ? filterModelsByQuery(rawModels, input.options.query)
            : rawModels;

          if (input.options.json) {
            return {
              exitCode: 0,
              stdout: `${JSON.stringify(
                {
                  ok: true,
                  task,
                  recommended: Boolean(input.options.recommended),
                  selectedModelId,
                  models: models.map((model) => ({
                    ...model,
                    selected: model.id === selectedModelId,
                  })),
                },
                null,
                2,
              )}\n`,
            };
          }
          return {
            exitCode: 0,
            stdout: formatModelsText(
              task,
              models,
              selectedModelId,
              Boolean(input.options.recommended),
            ),
          };
        },
      }),
      test: cliCommand({
        summary:
          "Run a live completion against Vercel AI Gateway and report latency, usage, and credits",
        options: {
          model: {
            type: "string",
            description:
              "Override the model ID to test (provider/model; defaults to configured text model)",
          },
          json: {
            type: "boolean",
            description: "Emit machine-readable JSON",
          },
        },
        async run(input, ctx) {
          if (input.options.model !== undefined) {
            const parsedModel = gatewayModelIdSchema.safeParse(
              input.options.model,
            );
            if (!parsedModel.success) {
              throw new PluginCliError(
                parsedModel.error.issues[0]?.message ??
                  "Invalid Vercel AI Gateway model ID.",
                {
                  code: "invalid_model",
                  hint: "Pass a provider/model ID such as anthropic/claude-haiku-5.5.",
                },
              );
            }
          }

          const status = await handlers.getStatus(ctx.signal);
          if (!status.ready) {
            throw new PluginCliError("No Vercel AI Gateway API key found.", {
              code: "missing_api_key",
              hint: "Set an API key override in Settings → Vercel AI Gateway, set AI_GATEWAY_API_KEY, or configure vercel-ai-gateway in Pi.",
            });
          }

          const targetModel = input.options.model ?? status.defaults.textModel;
          const startedAt = Date.now();
          let completion: AiGatewayCompleteResult;
          try {
            completion = await handlers.complete(
              {
                model: targetModel,
                prompt: CONNECTION_TEST_PROMPT,
                reasoningEffort: "none",
                maxTokens: CONNECTION_TEST_MAX_TOKENS,
              },
              ctx.signal,
            );
          } catch (error) {
            const message =
              error instanceof Error
                ? error.message
                : "Vercel AI Gateway connection test failed.";
            throw new PluginCliError(message, {
              code: "connection_failed",
              hint: "Run `bb ai-gateway status` to check which key source is active, or try another model with `--model`.",
            });
          }
          const latencyMs = Math.max(0, Date.now() - startedAt);
          const credits = await handlers
            .getCredits(ctx.signal)
            .catch(() => null);

          if (input.options.json) {
            return {
              exitCode: 0,
              stdout: `${JSON.stringify(
                {
                  ok: true,
                  sourceId: status.activeSourceId,
                  sourceLabel: status.activeSourceLabel,
                  model: completion.model,
                  latencyMs,
                  reply: completion.text,
                  usage: completion.usage,
                  credits,
                },
                null,
                2,
              )}\n`,
            };
          }

          const lines = [
            `Connection OK (${latencyMs} ms)`,
            `Source: ${status.activeSourceLabel ?? status.activeSourceId ?? "Unknown"}`,
            `Model: ${completion.model}`,
            `Reply: ${completion.text}`,
            `Tokens: ${completion.usage.inputTokens} in / ${completion.usage.outputTokens} out${
              completion.usage.costUsd !== null
                ? ` (${formatUsd(completion.usage.costUsd)})`
                : ""
            }`,
          ];
          if (credits !== null) {
            const parts: string[] = [];
            if (credits.balanceUsd !== null) {
              parts.push(`balance ${formatUsd(credits.balanceUsd)}`);
            }
            if (credits.totalUsedUsd !== null) {
              parts.push(`total used ${formatUsd(credits.totalUsedUsd)}`);
            }
            if (parts.length > 0) {
              lines.push(`Credits: ${parts.join(", ")}`);
            }
          }
          return {
            exitCode: 0,
            stdout: `${lines.join("\n")}\n`,
          };
        },
      }),
    },
  });
}
