/**
 * Pure execution and workspace validation helpers for `subagent_create` and
 * `subagent_batch`: provider lookup, 5-tier model matching, forgiving reasoning
 * resolution, never-raise permission reconciliation, service-tier adjustment,
 * and workspace argument validation.
 */

export type PermissionMode = "accept-edits" | "auto" | "full";

export interface ProviderSummary {
  id: string;
  displayName?: string | null;
  available?: boolean;
  capabilities?: {
    permissionModes?: readonly string[];
    supportsServiceTier?: boolean;
  };
  reasoningLevels?: readonly { id: string; label?: string }[];
  serviceTiers?: readonly { id: string; label?: string }[];
}

export interface CatalogModelEntry {
  id: string;
  model: string;
  displayName?: string;
  routeProviderId?: string;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  reasoningDiscovery?: string;
  supportedReasoningEfforts?: readonly { reasoningEffort: string; label?: string; description?: string }[];
  /** BB SDK declares `{ id, label?, description? }[]`; strings are also accepted for test fixtures. */
  supportedServiceTiers?: readonly (string | { id: string; label?: string; description?: string })[];
}

export type ModelMatch =
  | { kind: "match"; entry: CatalogModelEntry; via: "exact" | "case" | "suffix" | "route-tail" | "display-name" }
  | { kind: "ambiguous"; via: string; candidates: CatalogModelEntry[] }
  | { kind: "none"; suggestions: CatalogModelEntry[] };

const PERMISSION_RANK: Readonly<Record<PermissionMode, number>> = {
  "accept-edits": 0,
  auto: 1,
  full: 2,
};

function isPermissionMode(value: string): value is PermissionMode {
  return value === "accept-edits" || value === "auto" || value === "full";
}

function normalizeDisplayName(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s_]+|-(?=\D)/g, "-")
    .replace(/-+/g, "-");
}

function normalizeEffortKey(text: string): string {
  return text.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

function segmentsOf(value: string): string[] {
  return value.toLowerCase().split("/").filter(Boolean);
}

function routeOf(entry: CatalogModelEntry): string | null {
  if (entry.routeProviderId) return entry.routeProviderId.toLowerCase();
  const slash = entry.model.indexOf("/");
  return slash > 0 ? entry.model.slice(0, slash).toLowerCase() : null;
}

export function routeFromModelId(model: string | null | undefined): string | null {
  if (!model) return null;
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash).toLowerCase() : null;
}

/** Resolves a provider id or display name against `bb.sdk.providers.list()`. */
export function resolveProviderRef(
  providers: readonly ProviderSummary[],
  ref: string,
): { ok: true; provider: ProviderSummary } | { ok: false; error: string } {
  const query = ref.trim();
  const lower = query.toLowerCase();
  const match =
    providers.find(p => p.id === query) ??
    providers.find(p => p.id.toLowerCase() === lower) ??
    providers.find(p => p.displayName?.trim() === query) ??
    providers.find(p => p.displayName?.trim().toLowerCase() === lower);

  if (!match) {
    const availableIds = providers.map(p => p.id);
    const listText = availableIds.length > 0 ? ` Available: ${availableIds.join(", ")}.` : "";
    return { ok: false, error: `Unknown or disabled provider ${JSON.stringify(query)}.${listText}` };
  }
  if (match.available === false) {
    return { ok: false, error: `Provider ${match.id} is not available on this thread's machine.` };
  }
  return { ok: true, provider: match };
}

interface IndexedEntry {
  entry: CatalogModelEntry;
  primary: boolean;
  overlap: number;
}

function breakTies(candidates: readonly IndexedEntry[], affinityRoute: string | null): IndexedEntry[] {
  if (candidates.length <= 1) return [...candidates];

  // 1. Catalog `models` beats `selectedOnlyModels`.
  const primaries = candidates.filter(c => c.primary);
  let pool = primaries.length > 0 ? primaries : [...candidates];
  if (pool.length <= 1) return pool;

  // 2. Route affinity matching the inherited or project-default route.
  if (affinityRoute) {
    const affine = pool.filter(c => routeOf(c.entry) === affinityRoute);
    if (affine.length > 0) pool = affine;
    if (pool.length <= 1) return pool;
  }

  // 3. Longest segment overlap.
  const maxOverlap = Math.max(...pool.map(c => c.overlap));
  const longest = pool.filter(c => c.overlap === maxOverlap);
  return longest;
}

function endsWithSegments(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  const offset = haystack.length - needle.length;
  for (let i = 0; i < needle.length; i++) {
    if (haystack[offset + i] !== needle[i]) return false;
  }
  return true;
}

/**
 * Matches a caller's `model` query against catalog entries using 5 ordered tiers:
 * exact -> case-insensitive exact -> `/`-segment suffix -> route-tail -> display name.
 * Never auto-selects loose substring matches; those only appear in `suggestions`.
 */
export function matchModel(
  models: readonly CatalogModelEntry[],
  selectedOnlyModels: readonly CatalogModelEntry[],
  query: string,
  affinity: { route: string | null } = { route: null },
): ModelMatch {
  const q = query.trim();
  const qLower = q.toLowerCase();
  const qSegs = segmentsOf(q);
  const qDisplay = normalizeDisplayName(q);
  const affinityRoute = affinity.route?.toLowerCase() ?? null;

  const all: { entry: CatalogModelEntry; primary: boolean }[] = [
    ...models.map(entry => ({ entry, primary: true })),
    ...selectedOnlyModels.map(entry => ({ entry, primary: false })),
  ];

  // Deduplicate by canonical `entry.model` keeping primary precedence.
  const seen = new Set<string>();
  const deduped: { entry: CatalogModelEntry; primary: boolean }[] = [];
  for (const item of all) {
    const key = `${item.entry.id}\0${item.entry.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  const runTier = (
    via: "exact" | "case" | "suffix" | "route-tail" | "display-name",
    matcher: (entry: CatalogModelEntry) => number,
  ): ModelMatch | null => {
    const hits: IndexedEntry[] = [];
    for (const item of deduped) {
      const overlap = matcher(item.entry);
      if (overlap > 0) hits.push({ ...item, overlap });
    }
    if (hits.length === 0) return null;
    const narrowed = breakTies(hits, affinityRoute);
    if (narrowed.length === 1) {
      return { kind: "match", entry: narrowed[0]!.entry, via };
    }
    return { kind: "ambiguous", via, candidates: narrowed.map(c => c.entry) };
  };

  // Tier 1: exact id or model
  const exact = runTier("exact", e => (e.id === q || e.model === q ? Math.max(1, segmentsOf(e.model).length) : 0));
  if (exact) return exact;

  // Tier 2: case-insensitive exact
  const ci = runTier("case", e =>
    e.id.toLowerCase() === qLower || e.model.toLowerCase() === qLower ? Math.max(1, segmentsOf(e.model).length) : 0,
  );
  if (ci) return ci;

  // Tier 3: segment suffix (e.g. "claude-opus-5.5" or "anthropic/claude-opus-5.5" -> "vercel-ai-gateway/anthropic/claude-opus-5.5")
  const suffix = runTier("suffix", e => {
    const idSegs = segmentsOf(e.id);
    const modelSegs = segmentsOf(e.model);
    if (endsWithSegments(modelSegs, qSegs) || endsWithSegments(idSegs, qSegs)) {
      return qSegs.length;
    }
    return 0;
  });
  if (suffix) return suffix;

  // Tier 4: route tail (candidate is a segment suffix of query, e.g. pi route -> codex "openai/gpt-6.2-astra")
  const tail = runTier("route-tail", e => {
    const modelSegs = segmentsOf(e.model);
    const idSegs = segmentsOf(e.id);
    let best = 0;
    if (qSegs.length > modelSegs.length && endsWithSegments(qSegs, modelSegs)) {
      best = Math.max(best, modelSegs.length);
    }
    if (qSegs.length > idSegs.length && endsWithSegments(qSegs, idSegs)) {
      best = Math.max(best, idSegs.length);
    }
    return best;
  });
  if (tail) return tail;

  // Tier 5: normalized displayName
  const display = runTier("display-name", e =>
    e.displayName && normalizeDisplayName(e.displayName) === qDisplay ? 1 : 0,
  );
  if (display) return display;

  // No match: build up to 5 close suggestions via token/substring overlap.
  const qTokens = qDisplay.split(/[-/]+/).filter(token => token.length >= 2);
  const scored = deduped
    .map(({ entry }) => {
      const hay = `${entry.model.toLowerCase()} ${entry.displayName ? normalizeDisplayName(entry.displayName) : ""}`;
      let score = 0;
      if (hay.includes(qLower) || hay.includes(qDisplay)) score += 10;
      for (const token of qTokens) {
        if (hay.includes(token)) score += 2;
      }
      return { entry, score };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(item => item.entry);

  return { kind: "none", suggestions: scored };
}

/**
 * Resolves reasoning level with forgiving label matching (`"Extra High"` -> `"xhigh"`).
 * Unsupported requested levels throw; unsupported inherited levels fall back to default.
 */
export function resolveReasoning(args: {
  entry?: CatalogModelEntry;
  provider?: ProviderSummary;
  requested?: string;
  inherited?: string;
  providerId: string;
  model?: string;
}): { level?: string; note?: string } {
  const { entry, provider, requested, inherited, providerId, model } = args;
  const providerLevels = provider?.reasoningLevels ?? [];

  const matchFromList = (
    raw: string,
    efforts: readonly { id: string; label?: string }[],
  ): string | undefined => {
    const exact = efforts.find(item => item.id === raw);
    if (exact) return exact.id;
    const norm = normalizeEffortKey(raw);
    const matched = efforts.find(
      item =>
        normalizeEffortKey(item.id) === norm ||
        (item.label ? normalizeEffortKey(item.label) === norm : false),
    );
    return matched?.id;
  };

  if (entry) {
    const entryEfforts = (entry.supportedReasoningEfforts ?? []).map(effort => ({
      id: effort.reasoningEffort,
      label: effort.label ?? providerLevels.find(level => level.id === effort.reasoningEffort)?.label,
    }));
    const supportedIds = entryEfforts.map(e => e.id);

    if (requested) {
      const matched = matchFromList(requested, entryEfforts);
      if (matched) return { level: matched };
      const matchesDefault =
        entry.defaultReasoningEffort !== undefined &&
        normalizeEffortKey(requested) === normalizeEffortKey(entry.defaultReasoningEffort);
      if (supportedIds.length === 0 && matchesDefault) {
        return { level: entry.defaultReasoningEffort };
      }
      if (supportedIds.length === 0 && entry.reasoningDiscovery === "unknown") {
        return {
          level: requested,
          note:
            entry.defaultReasoningEffort && requested !== entry.defaultReasoningEffort
              ? `Reasoning level "${requested}" was not verifiable for ${providerId}/${model ?? entry.model}; passed through.`
              : undefined,
        };
      }
      const list = supportedIds.length > 0 ? supportedIds.join(", ") : (entry.defaultReasoningEffort ?? "none");
      throw new Error(
        `Reasoning level "${requested}" is not supported by ${providerId}/${model ?? entry.model}. Supported reasoning levels: ${list}.`,
      );
    }

    if (!inherited) return { level: entry.defaultReasoningEffort };
    if (supportedIds.length === 0) return { level: inherited };
    const matchedInherited = matchFromList(inherited, entryEfforts);
    if (matchedInherited) return { level: matchedInherited };
    return {
      level: entry.defaultReasoningEffort,
      note:
        entry.defaultReasoningEffort && entry.defaultReasoningEffort !== inherited
          ? `Reasoning level adjusted from ${inherited} to ${entry.defaultReasoningEffort} for ${providerId}/${entry.model}.`
          : undefined,
    };
  }

  // No catalog entry available: validate against provider-declared reasoningLevels if present.
  if (requested) {
    if (providerLevels.length > 0) {
      const matched = matchFromList(requested, providerLevels);
      if (matched) return { level: matched };
    }
    return { level: requested };
  }
  if (inherited && providerLevels.length > 0) {
    const matched = matchFromList(inherited, providerLevels);
    if (!matched) {
      return {
        level: undefined,
        note: `Dropped inherited reasoning level "${inherited}": ${providerId} does not list it.`,
      };
    }
    return { level: matched };
  }
  return { level: inherited };
}

/**
 * Enforces the never-raise permission invariant across providers and host ceilings:
 * keeps inherited if allowed, downgrades with a note if a lower mode is supported,
 * and rejects if the target provider only supports higher permission modes.
 */
export function reconcilePermission(args: {
  inherited: PermissionMode;
  supported?: readonly string[];
  ceiling?: string | null;
  providerId: string;
}): { mode: PermissionMode; note?: string } {
  const { inherited, providerId } = args;
  const ceiling: PermissionMode =
    args.ceiling && isPermissionMode(args.ceiling) ? args.ceiling : "full";
  const maxRank = Math.min(PERMISSION_RANK[inherited], PERMISSION_RANK[ceiling]);
  const supportedModes: PermissionMode[] =
    args.supported && args.supported.length > 0
      ? args.supported.filter(isPermissionMode)
      : ["accept-edits", "auto", "full"];

  const allowed = supportedModes.filter(mode => PERMISSION_RANK[mode] <= maxRank);
  if (allowed.includes(inherited)) {
    return { mode: inherited };
  }
  if (allowed.length > 0) {
    allowed.sort((a, b) => PERMISSION_RANK[b] - PERMISSION_RANK[a]);
    const lowered = allowed[0]!;
    const why =
      PERMISSION_RANK[ceiling] < PERMISSION_RANK[inherited]
        ? `host permission ceiling is ${ceiling}`
        : `${providerId} does not support ${inherited}`;
    return {
      mode: lowered,
      note: `Permission mode lowered from ${inherited} to ${lowered}: ${why}.`,
    };
  }
  const supportedText = supportedModes.join(", ") || "none";
  throw new Error(
    `${providerId} only runs in ${supportedText} permission mode, which is above this thread's ${inherited} mode; subagents never raise permissions.`,
  );
}

function serviceTierId(entry: string | { id: string }): string {
  return typeof entry === "string" ? entry : entry.id;
}

/**
 * Adjusts an inherited non-default service tier when the target provider or
 * model does not support it. When the provider supports tiers (e.g. Codex) but
 * the selected model does not (e.g. a `-fast` model), returns explicit `"default"`
 * so BB does not re-apply a project-level `fast` default; when the provider
 * itself does not support tiers (e.g. Pi/FX), returns `null` so the field is omitted.
 */
export function reconcileServiceTier(args: {
  inherited: string | null | undefined;
  provider?: ProviderSummary;
  entry?: CatalogModelEntry;
  providerId: string;
  model?: string;
}): { tier: string | null; note?: string } {
  const { inherited, provider, entry, providerId, model } = args;
  const providerSupportsTiers = provider?.capabilities?.supportsServiceTier !== false;
  if (!inherited || inherited === "default") {
    return { tier: inherited ?? null };
  }
  if (!providerSupportsTiers) {
    return {
      tier: null,
      note: `Dropped service tier "${inherited}": ${providerId} does not support service tiers.`,
    };
  }
  if (entry && Array.isArray(entry.supportedServiceTiers)) {
    const ids = entry.supportedServiceTiers.map(serviceTierId);
    if (ids.includes(inherited)) {
      return { tier: inherited };
    }
    return {
      tier: "default",
      note: `Reset service tier from "${inherited}" to "default": ${providerId}/${model ?? entry.model} does not support it.`,
    };
  }
  if (provider && Array.isArray(provider.serviceTiers) && provider.serviceTiers.length > 0) {
    if (provider.serviceTiers.some(t => t.id === inherited)) {
      return { tier: inherited };
    }
    return {
      tier: "default",
      note: `Reset service tier from "${inherited}" to "default": ${providerId} does not list that tier.`,
    };
  }
  return { tier: inherited };
}

const ABSOLUTE_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const GIT_BRANCH_FORBIDDEN_RE = /[\u0000-\u001F\u007F~^:?*[\]\\]/;
const GIT_BRANCH_WHITESPACE_RE = /\s/;
const GIT_RESERVED_BRANCH_NAMES = new Set(["HEAD", "FETCH_HEAD", "ORIG_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD"]);

/** Mirrors BB core's `isValidGitBranchName` rules so invalid refs fail before queueing or spawning. */
export function isValidGitBranchName(name: string): boolean {
  if (
    name.length === 0 ||
    name.trim().length === 0 ||
    name.startsWith("-") ||
    name.startsWith("/") ||
    name === "@" ||
    GIT_RESERVED_BRANCH_NAMES.has(name) ||
    GIT_BRANCH_FORBIDDEN_RE.test(name) ||
    GIT_BRANCH_WHITESPACE_RE.test(name) ||
    name.includes("..") ||
    name.includes("@{") ||
    name.includes("//") ||
    name.endsWith("/") ||
    name.endsWith(".")
  ) {
    return false;
  }
  const components = name.split("/");
  return components.every(
    component => component.length > 0 && !component.startsWith(".") && !component.endsWith(".lock"),
  );
}

export function normalizeDirectoryPath(raw: string): string {
  const trimmed = raw.trim();
  if (/^[A-Za-z]:[\\/]$/.test(trimmed) || trimmed === "/") return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

export function isPathInside(parentPath: string, candidatePath: string): boolean {
  const parent = normalizeDirectoryPath(parentPath);
  const child = normalizeDirectoryPath(candidatePath);
  if (parent === child) return false;
  const sep = parent.endsWith("/") || parent.endsWith("\\") ? "" : "/";
  return child.startsWith(`${parent}${sep}`);
}

/** Validates flat workspace inputs (`directory`, `worktree`, `baseBranch`) with clear errors. */
export function validateWorkspaceInput(input: {
  directory?: string;
  worktree?: boolean;
  baseBranch?: string;
}): { mode: "shared" } | { mode: "directory"; path: string } | { mode: "worktree"; baseBranch?: string } {
  const wantWorktree = input.worktree === true;
  if (input.directory && wantWorktree) {
    throw new Error("Pass either directory or worktree, not both.");
  }
  if (input.baseBranch && !wantWorktree) {
    throw new Error("baseBranch applies only with worktree: true.");
  }
  if (input.directory) {
    if (/[\u0000\r\n]/.test(input.directory) || !ABSOLUTE_PATH_RE.test(input.directory)) {
      throw new Error("directory must be an absolute path without control or newline characters.");
    }
    return { mode: "directory", path: normalizeDirectoryPath(input.directory) };
  }
  if (wantWorktree) {
    if (input.baseBranch) {
      const ref = input.baseBranch.trim();
      if (SHA_RE.test(ref)) {
        throw new Error(
          "baseBranch takes a branch name; BB worktrees cannot start from a commit. Create a branch at that commit or pass a prepared checkout as directory.",
        );
      }
      if (!isValidGitBranchName(ref)) {
        throw new Error(`Invalid baseBranch "${ref}": pass a valid Git branch name.`);
      }
      return { mode: "worktree", baseBranch: ref };
    }
    return { mode: "worktree" };
  }
  return { mode: "shared" };
}
