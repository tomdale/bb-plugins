import { createHash } from "node:crypto";
import type { Batch, Run } from "./contracts.ts";
import { declaresComplete } from "./timeout.ts";
import type { TurnFacts, TurnWindow } from "./transcript.ts";

export const OUTPUT_LIMIT = 32_000;
export const BATCH_OUTPUT_LIMIT = 96_000;
const BATCH_MEMBER_FLOOR = 2_000;
const GARBLED_MAX_CHARS = 40;
const STUB_MAX_CHARS = 300;
const SUBSTANTIVE_MIN_CHARS = 200;
const COMBINED_PREV_MIN_CHARS = 1_500;
const COMBINED_FINAL_MAX_CHARS = 600;
const COMBINED_MIN_RATIO = 4;

export type MessageClass = "ok" | "empty" | "stub" | "garbled";

export interface OutputSelection {
  text: string;
  source: "final" | "recovered" | "combined" | "none" | "final-only";
  final: MessageClass;
  fromLatestTurn: boolean;
  verdictText: string;
  warning: string | null;
}

const SPECIAL_TOKEN_RE = /<\|[^|>]{1,40}\|>|<\/?s>|\[\/?INST\]/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const LETTER_RE = /\p{L}/gu;
const LATIN_LETTER_RE = /\p{Script=Latin}/gu;
const NON_LATIN_TASK_HINT_RE =
  /\b(?:translat\w*|japanese|chinese|mandarin|cantonese|korean|arabic|russian|cyrillic|kanji|kana|hiragana|katakana|hangul|hebrew|greek|hindi|thai|vietnamese|unicode|utf-?8|non-latin|foreign|localize|i18n|l10n)\b/i;

const STUB_PATTERNS: readonly RegExp[] = [
  /\babove\b(?=\s*(?:[.,;:!)…]|$|\s+(?:the\s+)?(?:recap|card|reply|block|message|summary|report)\b))/i,
  /\b(?:see|in)\s+(?:my|the)\s+(?:previous|prior|preceding|earlier|last)\s+(?:message|reply|response|report)\b/i,
  /\b(?:review|report|findings|analysis|summary|audit)\s+(?:was\s+|were\s+|is\s+)?(?:already|previously)\s+(?:delivered|posted|provided|given|sent|shared|reported)\b/i,
  /\b(?:already|previously)\s+(?:delivered|posted|provided|given|sent|shared|reported)\s+(?:above|earlier|in\s+(?:my|the)\s+(?:previous|prior|earlier)\s+(?:message|reply|response|report))\b/i,
  /\b(?:reply|recap)\s+(?:block|card)\b/i,
];

const EXPLICIT_VERDICT_RE = /^\s*(?:[*_`#>]*\s*)?(?:COMPLETE|INCOMPLETE)\b/i;

function scriptMismatch(text: string, reference: string, task: string): boolean {
  if (NON_LATIN_TASK_HINT_RE.test(task)) return false;
  const letters = text.match(LETTER_RE);
  if (!letters || letters.length === 0) return false;
  const latinCount = text.match(LATIN_LETTER_RE)?.length ?? 0;
  const nonLatinFraction = (letters.length - latinCount) / letters.length;
  if (nonLatinFraction <= 0.5) return false;

  const refLetters = reference.match(LETTER_RE);
  if (!refLetters || refLetters.length < 4) return false;
  const refLatinCount = reference.match(LATIN_LETTER_RE)?.length ?? 0;
  return refLatinCount / refLetters.length >= 0.9;
}

export function classifyMessage(text: string, reference: string, task = reference): MessageClass {
  const trimmed = text.trim();
  if (!trimmed) return "empty";

  if (trimmed.length <= GARBLED_MAX_CHARS) {
    if (
      CONTROL_CHAR_RE.test(trimmed) ||
      SPECIAL_TOKEN_RE.test(trimmed) ||
      !LETTER_OR_DIGIT_RE.test(trimmed) ||
      scriptMismatch(trimmed, reference, task)
    ) {
      return "garbled";
    }
  }

  if (trimmed.length <= STUB_MAX_CHARS && STUB_PATTERNS.some(pattern => pattern.test(trimmed))) {
    return "stub";
  }

  return "ok";
}

function isSubstantive(text: string, reference: string, task: string): boolean {
  return text.trim().length >= SUBSTANTIVE_MIN_CHARS && classifyMessage(text, reference, task) === "ok";
}

function quoteSnippet(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  const clipped = collapsed.length > GARBLED_MAX_CHARS ? `${collapsed.slice(0, GARBLED_MAX_CHARS)}…` : collapsed;
  return JSON.stringify(clipped);
}

function referenceFor(turns: readonly TurnFacts[], task: string, excludeLatestFinal: boolean): string {
  const parts = [task];
  for (let t = 0; t < turns.length; t++) {
    const messages = turns[t]!.items.filter(item => item.kind === "message");
    const limit = t === 0 && excludeLatestFinal ? Math.max(0, messages.length - 1) : messages.length;
    for (let i = 0; i < limit; i++) {
      parts.push(messages[i]!.text);
    }
  }
  return parts.join("\n");
}

function looksLikeReport(text: string): boolean {
  return /^:{3,}reply\b|^#{1,3}\s+|\n#{1,3}\s+|\n[-*]\s+/m.test(text);
}

function findCombinedCandidate(latest: TurnFacts, finalIndex: number, reference: string, task: string): string | null {
  const finalItem = latest.items[finalIndex];
  if (!finalItem || finalItem.kind !== "message") return null;
  const finalTrimmed = finalItem.text.trim();
  if (finalTrimmed.length > COMBINED_FINAL_MAX_CHARS) return null;
  // Never merge an explicit wind-down verdict with an earlier pre-tool message.
  if (EXPLICIT_VERDICT_RE.test(finalTrimmed) || declaresComplete(finalTrimmed)) return null;

  let sawTool = false;
  for (let i = finalIndex - 1; i >= 0; i--) {
    const item = latest.items[i]!;
    if (item.kind === "tool") {
      sawTool = true;
      continue;
    }
    if (!sawTool) return null;
    const prevTrimmed = item.text.trim();
    if (
      isSubstantive(item.text, reference, task) &&
      prevTrimmed.length >= COMBINED_PREV_MIN_CHARS &&
      prevTrimmed.length >= COMBINED_MIN_RATIO * Math.max(1, finalTrimmed.length) &&
      looksLikeReport(prevTrimmed)
    ) {
      return item.text;
    }
    return null;
  }
  return null;
}

export function selectOutput(window: TurnWindow, task: string): OutputSelection {
  const effectiveTurns =
    window.turns.length > 0
      ? window.turns
      : window.partialNewestTurn
        ? [window.partialNewestTurn]
        : [];
  const latest = effectiveTurns[0];
  if (!latest) {
    return selectFinalOnly(null, task);
  }

  let finalIndex = -1;
  for (let i = latest.items.length - 1; i >= 0; i--) {
    if (latest.items[i]!.kind === "message") {
      finalIndex = i;
      break;
    }
  }

  const finalText = finalIndex >= 0 ? (latest.items[finalIndex] as { kind: "message"; text: string }).text : "";
  const reference = referenceFor(effectiveTurns, task, finalIndex >= 0);
  const finalClass = classifyMessage(finalText, reference, task);

  if (finalClass === "ok") {
    const prev = finalIndex >= 0 ? findCombinedCandidate(latest, finalIndex, reference, task) : null;
    if (prev !== null) {
      const combined = `${prev}\n\n${finalText}`;
      return {
        text: combined,
        source: "combined",
        final: "ok",
        fromLatestTurn: true,
        // Wind-down verdicts always read the worker's actual final reply, never an earlier pre-tool message.
        verdictText: finalText,
        warning: null,
      };
    }
    return {
      text: finalText,
      source: "final",
      final: "ok",
      fromLatestTurn: true,
      verdictText: finalText,
      warning: null,
    };
  }

  const candidates: { text: string; fromLatestTurn: boolean }[] = [];
  for (let t = 0; t < effectiveTurns.length; t++) {
    const turn = effectiveTurns[t]!;
    for (let i = turn.items.length - 1; i >= 0; i--) {
      if (t === 0 && i === finalIndex) continue;
      const item = turn.items[i]!;
      if (item.kind === "message") {
        candidates.push({ text: item.text, fromLatestTurn: t === 0 });
      }
    }
  }

  const recovered =
    candidates.find(c => c.fromLatestTurn && isSubstantive(c.text, reference, task)) ??
    candidates.find(c => !c.fromLatestTurn && isSubstantive(c.text, reference, task)) ??
    candidates.find(c => classifyMessage(c.text, reference, task) === "ok");

  if (recovered) {
    const warning =
      finalClass === "stub"
        ? null
        : finalClass === "empty"
          ? "The worker's final message was empty; delivered its last substantive message instead."
          : `The worker's final message was garbled (${quoteSnippet(finalText)}); delivered its last substantive message instead.`;
    return {
      text: recovered.text,
      source: "recovered",
      final: finalClass,
      fromLatestTurn: recovered.fromLatestTurn,
      verdictText: recovered.fromLatestTurn ? recovered.text : finalText,
      warning,
    };
  }

  const warning =
    finalClass === "empty"
      ? "The worker ended with an empty reply and its recent turns contain no report."
      : finalClass === "garbled"
        ? `The worker ended with a garbled reply (${quoteSnippet(finalText)}) and its recent turns contain no report.`
        : "The worker ended with a reply that points to an earlier report and its recent turns contain no report.";

  return {
    text: finalClass === "empty" ? "" : finalText,
    source: "none",
    final: finalClass,
    fromLatestTurn: true,
    verdictText: finalText,
    warning,
  };
}

export function selectFinalOnly(text: string | null, task: string): OutputSelection {
  const value = text ?? "";
  const finalClass = classifyMessage(value, task, task);
  if (finalClass === "ok") {
    return {
      text: value,
      source: "final-only",
      final: "ok",
      fromLatestTurn: true,
      verdictText: value,
      warning: null,
    };
  }
  const warning =
    finalClass === "empty"
      ? "The worker ended with an empty reply."
      : finalClass === "garbled"
        ? `The worker ended with a garbled reply (${quoteSnippet(value)}).`
        : "The worker ended with a reply that points to an earlier report.";
  return {
    text: finalClass === "empty" ? "" : value,
    source: "final-only",
    final: finalClass,
    fromLatestTurn: true,
    verdictText: value,
    warning,
  };
}

/** Tracks whether Markdown lines leave a backtick or tilde code fence unclosed. */
function unclosedFenceMarker(text: string): string | null {
  let open: { char: string; len: number } | null = null;
  for (const line of text.split("\n")) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!match) continue;
    const seq = match[1]!;
    if (!open) {
      open = { char: seq[0]!, len: seq.length };
    } else if (seq[0] === open.char && seq.length >= open.len && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
      open = null;
    }
  }
  return open ? open.char.repeat(open.len) : null;
}

export function boundOutput(
  text: string,
  limit = OUTPUT_LIMIT,
  options?: { marker?: (omitted: number) => string },
): { text: string; originalLength: number; truncated: boolean } {
  const originalLength = text.length;
  if (limit <= 0) {
    return { text: "", originalLength, truncated: originalLength > 0 };
  }
  if (originalLength <= limit) {
    return { text, originalLength, truncated: false };
  }

  const shortMarker = "\n…\n";
  const makeMarker =
    options?.marker ??
    ((omitted: number) =>
      `\n\n[… ${omitted} characters omitted; the full report is in the worker transcript linked below …]\n\n`);

  const sampleMarker = makeMarker(originalLength);
  if (limit <= sampleMarker.length + 16) {
    if (limit <= shortMarker.length + 2) {
      return { text: text.slice(0, limit), originalLength, truncated: true };
    }
    const available = limit - shortMarker.length;
    const headLen = Math.ceil(available * 0.75);
    const tailLen = available - headLen;
    return {
      text: `${text.slice(0, headLen)}${shortMarker}${tailLen > 0 ? text.slice(-tailLen) : ""}`.slice(0, limit),
      originalLength,
      truncated: true,
    };
  }

  const headTarget = Math.floor(limit * 0.75);
  const tailTarget = Math.floor(limit * 0.2);

  let headEnd = text.lastIndexOf("\n", headTarget);
  if (headEnd < Math.floor(headTarget * 0.5)) headEnd = headTarget;

  const tailFloor = Math.max(headEnd, originalLength - tailTarget);
  const nextNewline = text.indexOf("\n", tailFloor);
  const tailStart = nextNewline !== -1 && nextNewline + 1 < originalLength ? nextNewline + 1 : tailFloor;

  let head = text.slice(0, headEnd).trimEnd();
  let tail = text.slice(tailStart).trimStart();

  const openFence = unclosedFenceMarker(head);
  const fenceClose = openFence ? `\n${openFence}` : "";
  const tailOpen = unclosedFenceMarker(tail);
  const fenceReopen = openFence && tailOpen ? `${openFence}\n` : "";

  const omitted = Math.max(1, originalLength - head.length - tail.length);
  const marker = `${fenceClose}${makeMarker(omitted)}${fenceReopen}`;

  const combined = `${head}${marker}${tail}`;
  if (combined.length <= limit) {
    return { text: combined, originalLength, truncated: true };
  }

  const available = Math.max(0, limit - marker.length);
  const clippedHeadLen = Math.min(head.length, Math.floor(available * 0.78));
  const clippedTailLen = Math.max(0, available - clippedHeadLen);
  head = head.slice(0, clippedHeadLen).trimEnd();
  tail = clippedTailLen > 0 ? tail.slice(-clippedTailLen).trimStart() : "";
  const finalOpen = unclosedFenceMarker(head);
  const finalClose = finalOpen ? `\n${finalOpen}` : "";
  const finalTailOpen = unclosedFenceMarker(tail);
  const finalReopen = finalOpen && finalTailOpen ? `${finalOpen}\n` : "";
  const finalOmitted = Math.max(1, originalLength - head.length - tail.length);
  const finalMarker = `${finalClose}${makeMarker(finalOmitted)}${finalReopen}`;
  const result = `${head}${finalMarker}${tail}`;
  return {
    text: result.length <= limit ? result : `${head.slice(0, Math.max(0, limit - shortMarker.length))}${shortMarker}`.slice(0, limit),
    originalLength,
    truncated: true,
  };
}

/** One header line: workstreams reads everything after `<status>. ` up to the first newline as the error slot. */
function headerNote(...parts: (string | null | undefined)[]): string {
  return parts
    .filter((part): part is string => Boolean(part && part.trim()))
    .map(part => part.replace(/\s+/g, " ").trim())
    .join(" ")
    .slice(0, 600);
}

/** Concise one-line workspace note placed on the header line so `run.output === envelope.output` stays exact. */
export function workspaceHeaderNote(
  run: Pick<Run, "id" | "workspace">,
  retentionHours?: number,
): string | null {
  const ws = run.workspace;
  if (!ws || ws.mode === "shared") return null;
  if (ws.mode === "directory") {
    const dir = ws.path ?? ws.requestedPath;
    return dir ? `Workspace: folder ${dir}.` : null;
  }
  const loc = ws.path ?? "worktree";
  const branch = ws.branchName
    ? `branch ${ws.branchName}${ws.baseBranch ? ` from ${ws.baseBranch}` : ""}`
    : ws.baseBranch
      ? `from ${ws.baseBranch}`
      : "";
  const kept =
    ws.releasedAt !== null
      ? "released"
      : retentionHours && retentionHours > 0
        ? `kept until original thread archives, ${retentionHours}h after settling, or subagent_kill({ id: ${JSON.stringify(run.id)}, removeWorktree: true })`
        : `kept until original thread archives or subagent_kill({ id: ${JSON.stringify(run.id)}, removeWorktree: true })`;
  return `Workspace: worktree ${loc}${branch ? ` (${branch})` : ""}; ${kept}.`;
}

/**
 * Formats a completion notification whose outer envelope stays compatible with
 * Workstreams' `subagentEnvelope()` for all terminal statuses (`Full transcript:`
 * is always the final line, and `run.output === envelope.output`).
 */
export function completionEnvelope(
  run: Pick<Run, "id" | "title" | "status" | "error" | "output" | "outputWarning" | "threadId"> & {
    workspace?: Run["workspace"];
  },
  options?: { retentionHours?: number },
): string {
  const warning = run.outputWarning
    ? `Warning: ${run.outputWarning}${
        run.status === "completed"
          ? ` Ask it to restate with subagent_resume({ id: ${JSON.stringify(run.id)}, message }).`
          : ""
      }`
    : null;
  const resumeHint =
    run.status !== "completed"
      ? `Resume it with subagent_resume({ id: ${JSON.stringify(run.id)}, message? }) to continue with its context.`
      : null;
  const wsNote = run.workspace ? workspaceHeaderNote({ id: run.id, workspace: run.workspace }, options?.retentionHours) : null;
  const note = headerNote(run.error, warning, wsNote, resumeHint);
  const transcript = run.threadId ? `@thread:${run.threadId}` : "none";
  return `Subagent ${JSON.stringify(run.title)} (${run.id}) ${run.status}. ${note}\n${run.output}\nFull transcript: ${transcript}`;
}

/**
 * Water-fills `budget` across `lengths`: short members receive their full text
 * and unused budget flows evenly to longer members, bounded by `[floor, cap]`.
 */
export function allocateBatchShares(
  lengths: readonly number[],
  budget = BATCH_OUTPUT_LIMIT,
  floor = BATCH_MEMBER_FLOOR,
  cap = OUTPUT_LIMIT,
): number[] {
  const n = lengths.length;
  if (n === 0) return [];
  const shares = new Array<number>(n).fill(0);
  const active = new Set<number>();
  let remaining = budget;

  for (let i = 0; i < n; i++) {
    const need = Math.min(cap, Math.max(0, lengths[i]!));
    const base = Math.min(need, floor);
    shares[i] = base;
    remaining -= base;
    if (need > base) active.add(i);
  }

  while (remaining > 0 && active.size > 0) {
    const extraEach = Math.floor(remaining / active.size);
    if (extraEach === 0) {
      for (const idx of active) {
        if (remaining <= 0) break;
        const need = Math.min(cap, lengths[idx]!);
        if (shares[idx]! < need) {
          shares[idx]! += 1;
          remaining -= 1;
        }
      }
      break;
    }
    let progressed = false;
    for (const idx of [...active]) {
      const need = Math.min(cap, lengths[idx]!);
      const room = need - shares[idx]!;
      const add = Math.min(room, extraEach);
      if (add > 0) {
        shares[idx]! += add;
        remaining -= add;
        progressed = true;
      }
      if (shares[idx]! >= need) active.delete(idx);
    }
    if (!progressed) break;
  }
  return shares;
}

export function batchSection(
  run: Run,
  sectionOutput: string,
  options?: { retentionHours?: number },
): string {
  if (run.control !== "agent") {
    const transcript = run.threadId ? `@thread:${run.threadId}` : "none";
    const note = headerNote(
      `The user took it over as child thread ${transcript}; it no longer reports here.`,
      workspaceHeaderNote(run, options?.retentionHours),
    );
    return `Subagent ${JSON.stringify(run.title)} (${run.id}) detached. ${note}\n\nFull transcript: ${transcript}`;
  }
  return completionEnvelope({ ...run, output: sectionOutput }, options);
}

/**
 * Formats one combined batch notification and computes its SHA-256 hex digest
 * over the exact trimmed text (verified by Workstreams' `withoutSubagentDeliveries`).
 */
export function batchEnvelope(
  batch: Pick<Batch, "id" | "title">,
  members: readonly Run[],
  options?: { budget?: number; retentionHours?: number },
): { text: string; digest: string } {
  const counts: Record<"completed" | "failed" | "timed-out" | "killed" | "detached", number> = {
    completed: 0,
    failed: 0,
    "timed-out": 0,
    killed: 0,
    detached: 0,
  };
  for (const member of members) {
    if (member.control !== "agent") counts.detached += 1;
    else if (member.status === "completed") counts.completed += 1;
    else if (member.status === "failed") counts.failed += 1;
    else if (member.status === "timed-out") counts["timed-out"] += 1;
    else counts.killed += 1;
  }

  const order: (keyof typeof counts)[] = ["completed", "failed", "timed-out", "killed", "detached"];
  const summary = order
    .filter(key => counts[key] > 0)
    .map(key => `${counts[key]} ${key}`)
    .join(", ");

  const rawOutputs = members.map(member => (member.control !== "agent" ? "" : member.output));
  const shares = allocateBatchShares(rawOutputs.map(o => o.length), options?.budget ?? BATCH_OUTPUT_LIMIT);

  const sections = members.map((member, index) => {
    const raw = rawOutputs[index]!;
    const share = shares[index]!;
    const bounded =
      raw.length <= share
        ? raw
        : boundOutput(raw, share, {
            marker: omitted =>
              `\n\n[… ${omitted} characters omitted; subagent_status({ id: ${JSON.stringify(member.id)} }) returns up to ${OUTPUT_LIMIT.toLocaleString("en-US")} characters and the transcript below has the rest …]\n\n`,
          }).text;
    return `[subagent batch ${batch.id} member ${index + 1}/${members.length}]\n${batchSection(member, bounded, options)}`;
  });

  const text = [
    `Subagent batch ${JSON.stringify(batch.title)} (${batch.id}) settled: ${summary}.`,
    `Read a member's full stored output with subagent_status({ id }); subagent_resume({ id, message? }) continues one, and it then reports on its own.`,
    "",
    sections.join("\n\n"),
  ]
    .join("\n")
    .trim();

  const digest = createHash("sha256").update(text).digest("hex");
  return { text, digest };
}
