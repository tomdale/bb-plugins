import { describe, expect, it } from "vitest";
import {
  matchModel,
  reconcilePermission,
  reconcileServiceTier,
  resolveProviderRef,
  resolveReasoning,
  validateWorkspaceInput,
  type CatalogModelEntry,
  type ProviderSummary,
} from "./execution.ts";

const piModels: CatalogModelEntry[] = [
  {
    id: "vercel-ai-gateway/anthropic/claude-opus-5.5",
    model: "vercel-ai-gateway/anthropic/claude-opus-5.5",
    displayName: "Claude Opus 5.5",
    routeProviderId: "vercel-ai-gateway",
    isDefault: true,
    defaultReasoningEffort: "high",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [
      { reasoningEffort: "low" },
      { reasoningEffort: "medium" },
      { reasoningEffort: "high" },
      { reasoningEffort: "xhigh", label: "Extra High" },
    ],
  },
  {
    id: "vercel-ai-gateway/openai/gpt-6.2-astra",
    model: "vercel-ai-gateway/openai/gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    routeProviderId: "vercel-ai-gateway",
    defaultReasoningEffort: "high",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
  },
  {
    id: "vercel-ai-gateway/openai/gpt-6.2-astra-fast",
    model: "vercel-ai-gateway/openai/gpt-6.2-astra-fast",
    displayName: "GPT-6.2 Astra Fast",
    routeProviderId: "vercel-ai-gateway",
    defaultReasoningEffort: "medium",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
  },
  {
    id: "ollama/anthropic/claude-opus-5.5",
    model: "ollama/anthropic/claude-opus-5.5",
    displayName: "Claude Opus 5.5 (Ollama)",
    routeProviderId: "ollama",
    defaultReasoningEffort: "medium",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
  },
];

const codexModels: CatalogModelEntry[] = [
  {
    id: "gpt-6.1-sol",
    model: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    isDefault: true,
    defaultReasoningEffort: "high",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "ultra" }],
    supportedServiceTiers: [{ id: "default" }, { id: "fast" }],
  },
  {
    id: "openai/gpt-6.1-sol",
    model: "openai/gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    defaultReasoningEffort: "high",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [{ reasoningEffort: "high" }],
    supportedServiceTiers: [{ id: "default" }, { id: "fast" }],
  },
  {
    id: "openai/gpt-6.2-astra",
    model: "openai/gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    defaultReasoningEffort: "high",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
    supportedServiceTiers: [{ id: "default" }, { id: "fast" }],
  },
  {
    id: "openai/gpt-6.2-sol-fast",
    model: "openai/gpt-6.2-sol-fast",
    displayName: "GPT-6.2 Sol Fast",
    defaultReasoningEffort: "medium",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
    supportedServiceTiers: [],
  },
];

const piProvider: ProviderSummary = {
  id: "pi",
  displayName: "Pi",
  available: true,
  capabilities: { permissionModes: ["full"], supportsServiceTier: false },
  reasoningLevels: [
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
    { id: "xhigh", label: "Extra High" },
  ],
};

const codexProvider: ProviderSummary = {
  id: "codex",
  displayName: "Codex",
  available: true,
  capabilities: { permissionModes: ["accept-edits", "auto", "full"], supportsServiceTier: true },
  serviceTiers: [{ id: "default" }, { id: "fast" }, { id: "ultrafast" }],
};

const fxProvider: ProviderSummary = {
  id: "fx",
  displayName: "FX",
  available: true,
  capabilities: { permissionModes: ["accept-edits", "full"], supportsServiceTier: false },
};

describe("resolveProviderRef", () => {
  it("matches by id or display name and rejects unknown or unavailable providers", () => {
    const providers = [piProvider, codexProvider, { ...fxProvider, available: false }];
    expect(resolveProviderRef(providers, "codex")).toMatchObject({ ok: true, provider: { id: "codex" } });
    expect(resolveProviderRef(providers, "Codex")).toMatchObject({ ok: true, provider: { id: "codex" } });
    expect(resolveProviderRef(providers, "fx")).toMatchObject({ ok: false, error: expect.stringContaining("not available") });
    expect(resolveProviderRef(providers, "nope")).toMatchObject({ ok: false, error: expect.stringContaining("Available: pi, codex, fx") });
  });
});

describe("matchModel", () => {
  it("matches exact, segment suffix, route tail, and display name without matching -fast siblings", () => {
    expect(matchModel(codexModels, [], "gpt-6.1-sol")).toMatchObject({
      kind: "match",
      via: "exact",
      entry: { model: "gpt-6.1-sol" },
    });
    expect(matchModel(piModels, [], "gpt-6.2-astra")).toMatchObject({
      kind: "match",
      via: "suffix",
      entry: { model: "vercel-ai-gateway/openai/gpt-6.2-astra" },
    });
    expect(matchModel(codexModels, [], "vercel-ai-gateway/openai/gpt-6.2-astra")).toMatchObject({
      kind: "match",
      via: "route-tail",
      entry: { model: "openai/gpt-6.2-astra" },
    });
    expect(matchModel(piModels, [], "GPT-6.2 Astra")).toMatchObject({
      kind: "match",
      via: "display-name",
      entry: { model: "vercel-ai-gateway/openai/gpt-6.2-astra" },
    });
  });

  it("uses route affinity to break ties and reports ambiguity when ties remain", () => {
    expect(matchModel(piModels, [], "claude-opus-5.5", { route: "vercel-ai-gateway" })).toMatchObject({
      kind: "match",
      entry: { model: "vercel-ai-gateway/anthropic/claude-opus-5.5" },
    });
    expect(matchModel(piModels, [], "claude-opus-5.5", { route: null })).toMatchObject({
      kind: "ambiguous",
      candidates: expect.arrayContaining([
        expect.objectContaining({ model: "vercel-ai-gateway/anthropic/claude-opus-5.5" }),
        expect.objectContaining({ model: "ollama/anthropic/claude-opus-5.5" }),
      ]),
    });
  });

  it("returns close suggestions on no match without auto-selecting substrings", () => {
    const result = matchModel(piModels, [], "opus-5.5");
    expect(result.kind).toBe("none");
    if (result.kind === "none") {
      expect(result.suggestions.map(s => s.model)).toContain("vercel-ai-gateway/anthropic/claude-opus-5.5");
    }
  });
});

describe("resolveReasoning, reconcilePermission, reconcileServiceTier", () => {
  it("normalizes forgiving reasoning labels and drops unsupported inherited levels", () => {
    expect(
      resolveReasoning({
        entry: piModels[0],
        provider: piProvider,
        requested: "Extra High",
        providerId: "pi",
      }),
    ).toEqual({ level: "xhigh" });

    expect(
      resolveReasoning({
        entry: undefined,
        provider: piProvider,
        inherited: "ultra",
        providerId: "pi",
      }),
    ).toMatchObject({ level: undefined, note: expect.stringContaining("Dropped inherited reasoning level") });
  });

  it("never raises permissions, downgrades with a note when possible, and rejects otherwise", () => {
    expect(() =>
      reconcilePermission({
        inherited: "accept-edits",
        supported: piProvider.capabilities?.permissionModes,
        ceiling: "full",
        providerId: "pi",
      }),
    ).toThrow(/never raise permissions/);

    expect(
      reconcilePermission({
        inherited: "auto",
        supported: fxProvider.capabilities?.permissionModes,
        ceiling: "full",
        providerId: "fx",
      }),
    ).toMatchObject({ mode: "accept-edits", note: expect.stringContaining("lowered from auto to accept-edits") });

    expect(
      reconcilePermission({
        inherited: "full",
        supported: codexProvider.capabilities?.permissionModes,
        ceiling: "auto",
        providerId: "codex",
      }),
    ).toMatchObject({ mode: "auto", note: expect.stringContaining("ceiling") });
  });

  it("drops unsupported service tiers across providers and on same-provider -fast models", () => {
    expect(
      reconcileServiceTier({
        inherited: "fast",
        provider: piProvider,
        entry: piModels[0],
        providerId: "pi",
      }),
    ).toMatchObject({ tier: null, note: expect.stringContaining("does not support service tiers") });

    expect(
      reconcileServiceTier({
        inherited: "fast",
        provider: codexProvider,
        entry: codexModels[3], // supportedServiceTiers: []
        providerId: "codex",
      }),
    ).toMatchObject({ tier: "default", note: expect.stringContaining('Reset service tier from "fast" to "default"') });

    expect(
      reconcileServiceTier({
        inherited: "fast",
        provider: codexProvider,
        entry: codexModels[0],
        providerId: "codex",
      }),
    ).toEqual({ tier: "fast" });
  });

  it("preserves explicit unverifiable reasoning effort with a note when reasoningDiscovery is unknown", () => {
    const unknownModel: CatalogModelEntry = {
      id: "custom/model",
      model: "custom/model",
      defaultReasoningEffort: "medium",
      reasoningDiscovery: "unknown",
      supportedReasoningEfforts: [],
    };
    expect(
      resolveReasoning({
        entry: unknownModel,
        requested: "high",
        providerId: "pi",
      }),
    ).toMatchObject({ level: "high", note: expect.stringContaining("not verifiable") });
  });
});

describe("validateWorkspaceInput", () => {
  it("validates mutual exclusivity, absolute paths, and BB Git branch-name rules vs SHAs", () => {
    expect(validateWorkspaceInput({})).toEqual({ mode: "shared" });
    expect(validateWorkspaceInput({ directory: "/tmp/review/" })).toEqual({ mode: "directory", path: "/tmp/review" });
    expect(validateWorkspaceInput({ worktree: true, baseBranch: "main" })).toEqual({
      mode: "worktree",
      baseBranch: "main",
    });
    expect(() => validateWorkspaceInput({ directory: "/tmp/a", worktree: true })).toThrow(/not both/);
    expect(() => validateWorkspaceInput({ baseBranch: "main" })).toThrow(/worktree: true/);
    expect(() => validateWorkspaceInput({ directory: "relative/path" })).toThrow(/absolute/);
    expect(() => validateWorkspaceInput({ worktree: true, baseBranch: "1db326bd1ee0" })).toThrow(/branch name/);
    expect(() => validateWorkspaceInput({ worktree: true, baseBranch: "bad..ref" })).toThrow(/Invalid baseBranch/);
    expect(() => validateWorkspaceInput({ worktree: true, baseBranch: "feature." })).toThrow(/Invalid baseBranch/);
    expect(() => validateWorkspaceInput({ worktree: true, baseBranch: "topic/.hidden" })).toThrow(/Invalid baseBranch/);
    expect(() => validateWorkspaceInput({ worktree: true, baseBranch: "HEAD" })).toThrow(/Invalid baseBranch/);
  });
});
