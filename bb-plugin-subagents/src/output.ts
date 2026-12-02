import type { Run } from "./contracts.ts";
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

const STUB_PATTERNS: readonly RegExp[] = [
  /\babove\b(?=\s*(?:[.,;:!)…]|$|\s+(?:the\s+)?(?:recap|card|reply|block|message|summary|report)\b))/i,
  /\b(?:see|in)\s+(?:my|the)\s+(?:previous|prior|preceding|earlier|last)\s+(?:message|reply|response|report)\b/i,
  /\b(?:already|previously)\s+(?:delivered|posted|provided|given|sent|shared|reported)\b/i,
  /\b(?:reply|recap)\s+(?:block|card)\b/i,
];

function scriptMismatch(text: string, reference: string): boolean {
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

export function classifyMessage(text: string, reference: string): MessageClass {
  const trimmed = text.trim();
  if (!trimmed) return "empty";

  if (trimmed.length <= GARBLED_MAX_CHARS) {
    if (
      CONTROL_CHAR_RE.test(trimmed) ||
      SPECIAL_TOKEN_RE.test(trimmed) ||
      !LETTER_OR_DIGIT_RE.test(trimmed) ||
      scriptMismatch(trimmed, reference)
    ) {
      return "garbled";
    }
  }

  if (trimmed.length <= STUB_MAX_CHARS && STUB_PATTERNS.some(pattern => pattern.test(trimmed))) {
    return "stub";
  }

  return "ok";
}

function isSubstantive(text: string, reference: string): boolean {
  return text.trim().length >= SUBSTANTIVE_MIN_CHARS && classifyMessage(text, reference) === "ok";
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

function findCombinedCandidate(latest: TurnFacts, finalIndex: number, reference: string): string | null {
  const finalItem = latest.items[finalIndex];
  if (!finalItem || finalItem.kind !== "message") return null;
  const finalTrimmed = finalItem.text.trim();
  if (finalTrimmed.length > COMBINED_FINAL_MAX_CHARS) return null;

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
      isSubstantive(item.text, reference) &&
      prevTrimmed.length >= COMBINED_PREV_MIN_CHARS &&
      prevTrimmed.length >= COMBINED_MIN_RATIO * Math.max(1, finalTrimmed.length)
    ) {
      return item.text;
    }
    return null;
  }
  return null;
}

export function selectOutput(window: TurnWindow, task: string): OutputSelection {
  const latest = window.turns[0];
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
  const reference = referenceFor(window.turns, task, finalIndex >= 0);
  const finalClass = classifyMessage(finalText, reference);

  if (finalClass === "ok") {
    const prev = finalIndex >= 0 ? findCombinedCandidate(latest, finalIndex, reference) : null;
    if (prev !== null) {
      const combined = `${prev}\n\n${finalText}`;
      return {
        text: combined,
        source: "combined",
        final: "ok",
        fromLatestTurn: true,
        verdictText: combined,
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
  for (let t = 0; t < window.turns.length; t++) {
    const turn = window.turns[t]!;
    for (let i = turn.items.length - 1; i >= 0; i--) {
      if (t === 0 && i === finalIndex) continue;
      const item = turn.items[i]!;
      if (item.kind === "message") {
        candidates.push({ text: item.text, fromLatestTurn: t === 0 });
      }
    }
  }

  const recovered =
    candidates.find(c => c.fromLatestTurn && isSubstantive(c.text, reference)) ??
    candidates.find(c => !c.fromLatestTurn && isSubstantive(c.text, reference)) ??
    candidates.find(c => classifyMessage(c.text, reference) === "ok");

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
  const finalClass = classifyMessage(value, task);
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

export function boundOutput(
  text: string,
  limit = OUTPUT_LIMIT,
): { text: string; originalLength: number; truncated: boolean } {
  const originalLength = text.length;
  if (originalLength <= limit) {
    return { text, originalLength, truncated: false };
  }

  const headTarget = Math.floor(limit * 0.75);
  const tailTarget = Math.floor(limit * 0.2);

  let headEnd = text.lastIndexOf("\n", headTarget);
  if (headEnd < Math.floor(headTarget * 0.5)) headEnd = headTarget;

  const tailFloor = Math.max(headEnd, originalLength - tailTarget);
  const nextNewline = text.indexOf("\n", tailFloor);
  const tailStart = nextNewline !== -1 && nextNewline + 1 < originalLength ? nextNewline + 1 : tailFloor;

  const head = text.slice(0, headEnd).trimEnd();
  const tail = text.slice(tailStart).trimStart();
  const omitted = Math.max(1, originalLength - head.length - tail.length);
  const marker = `\n\n[… ${omitted} characters omitted; the full report is in the worker transcript linked below …]\n\n`;

  const combined = `${head}${marker}${tail}`;
  if (combined.length <= limit) {
    return { text: combined, originalLength, truncated: true };
  }

  const available = Math.max(0, limit - marker.length);
  const clippedHeadLen = Math.min(head.length, Math.floor(available * 0.78));
  const clippedTailLen = Math.max(0, available - clippedHeadLen);
  const finalHead = head.slice(0, clippedHeadLen).trimEnd();
  const finalTail = clippedTailLen > 0 ? tail.slice(-clippedTailLen).trimStart() : "";
  const finalOmitted = Math.max(1, originalLength - finalHead.length - finalTail.length);
  const finalMarker = `\n\n[… ${finalOmitted} characters omitted; the full report is in the worker transcript linked below …]\n\n`;
  return {
    text: `${finalHead}${finalMarker}${finalTail}`,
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

export function completionEnvelope(run: Pick<Run, "id" | "title" | "status" | "error" | "output" | "outputWarning" | "threadId">): string {
  const warning = run.outputWarning
    ? `Warning: ${run.outputWarning}${
        run.status === "completed"
          ? ` Ask it to restate with subagent_resume({ id: ${JSON.stringify(run.id)}, message }).`
          : ""
      }`
    : null;
  const note = headerNote(run.error, warning);
  return `Subagent ${JSON.stringify(run.title)} (${run.id}) ${run.status}. ${note}\n${run.output}\nFull transcript: @thread:${run.threadId}${
    run.status !== "completed"
      ? `\nResume it with subagent_resume({ id: ${JSON.stringify(run.id)}, message? }) to continue with its context.`
      : ""
  }`;
}
