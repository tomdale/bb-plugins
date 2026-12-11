import type { Run } from "./contracts.ts";
import { declaresComplete } from "./timeout.ts";
import type { TurnFacts, TurnWindow } from "./transcript.ts";

export const OUTPUT_LIMIT = 32_000;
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
): { text: string; originalLength: number; truncated: boolean } {
  const originalLength = text.length;
  if (limit <= 0) {
    return { text: "", originalLength, truncated: originalLength > 0 };
  }
  if (originalLength <= limit) {
    return { text, originalLength, truncated: false };
  }

  const shortMarker = "\n…\n";
  const makeMarker = (omitted: number) =>
    `\n\n[… ${omitted} characters omitted; the full report is in the worker transcript linked below …]\n\n`;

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

/**
 * Formats a completion notification whose outer envelope stays compatible with
 * Workstreams' `subagentEnvelope()` for all terminal statuses (`Full transcript:`
 * is always the final line, and `run.output === envelope.output`).
 */
export function completionEnvelope(
  run: Pick<Run, "id" | "title" | "status" | "error" | "output" | "outputWarning" | "threadId">,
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
  const note = headerNote(run.error, warning, resumeHint);
  return `Subagent ${JSON.stringify(run.title)} (${run.id}) ${run.status}. ${note}\n${run.output}\nFull transcript: @thread:${run.threadId}`;
}
