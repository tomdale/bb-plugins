import { useEffect, useMemo, useState } from "react";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders as useProviders,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { cn } from "../lib/utils.js";
import type { Run } from "./contracts.ts";
import {
  formatModelDisplayName,
  reasoningLevelLabel,
  splitModelLabelTag,
  stripModelBrandPrefix,
} from "./status.ts";

export type ProviderDirectory = ReturnType<typeof useProviders>["providers"];
export type CatalogModelLabels = ReadonlyMap<string, string>;

/**
 * Resolves model display names from BB's execution-options catalog when available,
 * so routes like "vercel-ai-gateway/openai/gpt-6.1-sol" use their declared
 * displayName ("GPT-6.1 Sol") alongside the slug formatter fallback.
 */
export function useCatalogModelLabels(
  runs: readonly Run[],
  environmentId?: string | null,
): CatalogModelLabels {
  const sdk = useSdk();
  const [labels, setLabels] = useState<ReadonlyMap<string, string>>(() => new Map());
  const pairsKey = useMemo(() => {
    const pairs = new Set<string>();
    for (const run of runs) {
      if (run.providerId) pairs.add(`${run.providerId}\0${run.model ?? ""}`);
    }
    return [...pairs].sort().join("\n");
  }, [runs]);
  useEffect(() => {
    const executionOptions = sdk?.system?.executionOptions;
    if (!pairsKey || typeof executionOptions !== "function") return;
    let current = true;
    void Promise.all(
      pairsKey.split("\n").map(async pair => {
        const [providerId, selectedModel] = pair.split("\0");
        if (!providerId) return null;
        try {
          const result = await executionOptions({
            providerId,
            ...(environmentId ? { environmentId } : {}),
            ...(selectedModel ? { selectedModel } : {}),
          });
          return { providerId, result };
        } catch {
          return null;
        }
      }),
    ).then(results => {
      if (!current) return;
      const next = new Map<string, string>();
      for (const item of results) {
        if (!item?.result) continue;
        const { providerId, result } = item;
        for (const entry of [...(result.models ?? []), ...(result.selectedOnlyModels ?? [])]) {
          if (entry.displayName) {
            next.set(`${providerId}\0${entry.model}`, entry.displayName);
            const suffix = entry.model.split("/").pop();
            if (suffix && !next.has(`${providerId}\0${suffix}`)) {
              next.set(`${providerId}\0${suffix}`, entry.displayName);
            }
          }
        }
      }
      setLabels(next);
    });
    return () => {
      current = false;
    };
  }, [environmentId, pairsKey, sdk]);
  return labels;
}

function resolveModelLabel(
  providerId: string | null,
  model: string | null | undefined,
  brandPrefix: string | undefined,
  catalogLabels: CatalogModelLabels,
): { base: string; tag: string | null } {
  const catalogName =
    providerId && model
      ? catalogLabels.get(`${providerId}\0${model}`) ??
        catalogLabels.get(`${providerId}\0${model.split("/").pop() ?? ""}`)
      : undefined;
  const label = catalogName
    ? stripModelBrandPrefix(catalogName, brandPrefix)
    : formatModelDisplayName(model, brandPrefix);
  return splitModelLabelTag(label);
}

/**
 * Standard BB provider icon + model display name + reasoning level line,
 * matching BB's `ModelReasoningPicker` trigger presentation.
 */
export function RunExecutionSummary({
  run,
  providers,
  catalogLabels,
  padded,
}: {
  run: Run;
  providers: ProviderDirectory;
  catalogLabels: CatalogModelLabels;
  padded?: boolean;
}) {
  const providerId = run.providerId ?? "pi";
  const provider = providers.find(entry => entry.id === providerId);
  const { base: modelBase, tag: modelTag } = resolveModelLabel(
    providerId,
    run.model,
    provider?.strings?.brandPrefix,
    catalogLabels,
  );
  const reasoning = reasoningLevelLabel(run.reasoningLevel, provider?.reasoningLevels);

  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5 text-xs leading-tight text-muted-foreground",
        padded && "mt-0.5 pl-[22px]",
      )}
    >
      <ProviderIcon
        providerKind="agent"
        provider={provider ?? { id: providerId }}
        className="size-4 min-h-0 min-w-0 shrink-0"
      />
      <span className="min-w-0 truncate">{modelBase}</span>
      {modelTag ? <span className="shrink-0 text-subtle-foreground">{modelTag}</span> : null}
      {reasoning ? <span className="shrink-0 text-subtle-foreground">{reasoning}</span> : null}
    </span>
  );
}

/**
 * Minimal harness icon + model name line for compact surfaces such as the
 * thread context card and narrow-pane banner details. Pass `showReasoning`
 * when rendering inside hover details to include the resolved reasoning level.
 */
export function CompactRunExecution({
  run,
  providers,
  catalogLabels,
  showReasoning = false,
  modelClassName,
  className,
}: {
  run: Run;
  providers: ProviderDirectory;
  catalogLabels: CatalogModelLabels;
  showReasoning?: boolean;
  modelClassName?: string;
  className?: string;
}) {
  const providerId = run.providerId?.trim() || null;
  const rawModel = run.model?.trim() || null;
  const provider = providerId ? providers.find(entry => entry.id === providerId) : undefined;
  const reasoning = showReasoning
    ? reasoningLevelLabel(run.reasoningLevel, provider?.reasoningLevels)
    : null;
  if (!providerId && !rawModel && !reasoning) return null;

  const providerName = provider?.displayName?.trim() || providerId;
  const model = rawModel
    ? resolveModelLabel(providerId, rawModel, provider?.strings?.brandPrefix, catalogLabels)
    : null;

  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1 text-[11px] leading-3.5 text-muted-foreground",
        className,
      )}
    >
      {providerId ? (
        <ProviderIcon
          providerKind="agent"
          provider={provider ?? { id: providerId }}
          aria-label={model && providerName ? providerName : undefined}
          className="size-3 min-h-0 min-w-0 shrink-0"
        />
      ) : null}
      {model ? (
        <>
          <span className={cn("min-w-0 truncate", modelClassName)}>{model.base}</span>
          {model.tag ? <span className="shrink-0 text-subtle-foreground">{model.tag}</span> : null}
        </>
      ) : providerName ? (
        <span className={cn("min-w-0 truncate", modelClassName)}>{providerName}</span>
      ) : null}
      {reasoning ? (
        <span className={cn("shrink-0 text-muted-foreground", (model || providerName) && "ml-0.5")}>
          {reasoning}
        </span>
      ) : null}
    </span>
  );
}
