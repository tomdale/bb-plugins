/**
 * Double-press and multi-step keyboard chord parsing and matching.
 *
 * Every preset key (such as Left Option) compiles into the same two-step chord
 * representation as a custom chord, so double-presses, simultaneous modifier
 * chords, modifier+key chords, and leader sequences share one state machine.
 */

export type ModifierKind = "alt" | "meta" | "shift" | "control";
export type ModifierSide = "left" | "right" | "either";

export type ModifierRequirement = {
  kind: ModifierKind;
  side: ModifierSide;
};

export type KeyMatcher = {
  /** Canonical DOM KeyboardEvent.code (e.g. "Space", "KeyK", "Digit1"). */
  code: string;
  /** Fallback lowercase KeyboardEvent.key for synthetic events without `code`. */
  key: string;
};

export type ChordStep = {
  /** Exact modifiers that must be held when this step activates. */
  modifiers: readonly ModifierRequirement[];
  /** Non-modifier key for this step, or null for a modifier-only press. */
  key: KeyMatcher | null;
};

export const DOUBLE_PRESS_KEYS = [
  "left-option",
  "right-option",
  "option",
  "left-command",
  "right-command",
  "command",
  "left-shift",
  "right-shift",
  "shift",
  "left-control",
  "right-control",
  "control",
  "custom",
] as const;

export type DoublePressKey = (typeof DOUBLE_PRESS_KEYS)[number];

export const DOUBLE_PRESS_KEY_LABELS: Record<DoublePressKey, string> = {
  "left-option": "Left Option",
  "right-option": "Right Option",
  option: "Either Option",
  "left-command": "Left Command",
  "right-command": "Right Command",
  command: "Either Command",
  "left-shift": "Left Shift",
  "right-shift": "Right Shift",
  shift: "Either Shift",
  "left-control": "Left Control",
  "right-control": "Right Control",
  control: "Either Control",
  custom: "Custom chord",
};

export const DEFAULT_DOUBLE_PRESS_KEY = "left-option" as const;
export const DEFAULT_DOUBLE_PRESS_CHORD = "AltLeft AltLeft";
export const DEFAULT_DOUBLE_PRESS_DELAY_MS = 350;
export const MIN_DOUBLE_PRESS_DELAY_MS = 100;
export const MAX_DOUBLE_PRESS_DELAY_MS = 1500;

/** Max duration of an intermediate bare-modifier tap before it counts as a hold. */
const MIN_TAP_HOLD_MS = 350;
const MAX_CHORD_STEPS = 4;

const PRESET_MODIFIER: Record<Exclude<DoublePressKey, "custom">, ModifierRequirement> = {
  "left-option": { kind: "alt", side: "left" },
  "right-option": { kind: "alt", side: "right" },
  option: { kind: "alt", side: "either" },
  "left-command": { kind: "meta", side: "left" },
  "right-command": { kind: "meta", side: "right" },
  command: { kind: "meta", side: "either" },
  "left-shift": { kind: "shift", side: "left" },
  "right-shift": { kind: "shift", side: "right" },
  shift: { kind: "shift", side: "either" },
  "left-control": { kind: "control", side: "left" },
  "right-control": { kind: "control", side: "right" },
  control: { kind: "control", side: "either" },
};

const MODIFIER_ALIASES: Record<string, ModifierRequirement> = {
  altleft: { kind: "alt", side: "left" },
  "left-option": { kind: "alt", side: "left" },
  leftoption: { kind: "alt", side: "left" },
  "left-alt": { kind: "alt", side: "left" },
  leftalt: { kind: "alt", side: "left" },
  lalt: { kind: "alt", side: "left" },
  loption: { kind: "alt", side: "left" },
  lopt: { kind: "alt", side: "left" },

  altright: { kind: "alt", side: "right" },
  "right-option": { kind: "alt", side: "right" },
  rightoption: { kind: "alt", side: "right" },
  "right-alt": { kind: "alt", side: "right" },
  rightalt: { kind: "alt", side: "right" },
  ralt: { kind: "alt", side: "right" },
  roption: { kind: "alt", side: "right" },
  ropt: { kind: "alt", side: "right" },

  alt: { kind: "alt", side: "either" },
  option: { kind: "alt", side: "either" },
  opt: { kind: "alt", side: "either" },
  "⌥": { kind: "alt", side: "either" },

  metaleft: { kind: "meta", side: "left" },
  "left-command": { kind: "meta", side: "left" },
  leftcommand: { kind: "meta", side: "left" },
  "left-cmd": { kind: "meta", side: "left" },
  leftcmd: { kind: "meta", side: "left" },
  "left-meta": { kind: "meta", side: "left" },
  leftmeta: { kind: "meta", side: "left" },
  lmeta: { kind: "meta", side: "left" },
  lcmd: { kind: "meta", side: "left" },

  metaright: { kind: "meta", side: "right" },
  "right-command": { kind: "meta", side: "right" },
  rightcommand: { kind: "meta", side: "right" },
  "right-cmd": { kind: "meta", side: "right" },
  rightcmd: { kind: "meta", side: "right" },
  "right-meta": { kind: "meta", side: "right" },
  rightmeta: { kind: "meta", side: "right" },
  rmeta: { kind: "meta", side: "right" },
  rcmd: { kind: "meta", side: "right" },

  meta: { kind: "meta", side: "either" },
  command: { kind: "meta", side: "either" },
  cmd: { kind: "meta", side: "either" },
  "⌘": { kind: "meta", side: "either" },

  shiftleft: { kind: "shift", side: "left" },
  "left-shift": { kind: "shift", side: "left" },
  leftshift: { kind: "shift", side: "left" },
  lshift: { kind: "shift", side: "left" },

  shiftright: { kind: "shift", side: "right" },
  "right-shift": { kind: "shift", side: "right" },
  rightshift: { kind: "shift", side: "right" },
  rshift: { kind: "shift", side: "right" },

  shift: { kind: "shift", side: "either" },
  "⇧": { kind: "shift", side: "either" },

  controlleft: { kind: "control", side: "left" },
  "left-control": { kind: "control", side: "left" },
  leftcontrol: { kind: "control", side: "left" },
  "left-ctrl": { kind: "control", side: "left" },
  leftctrl: { kind: "control", side: "left" },
  lcontrol: { kind: "control", side: "left" },
  lctrl: { kind: "control", side: "left" },

  controlright: { kind: "control", side: "right" },
  "right-control": { kind: "control", side: "right" },
  rightcontrol: { kind: "control", side: "right" },
  "right-ctrl": { kind: "control", side: "right" },
  rightctrl: { kind: "control", side: "right" },
  rcontrol: { kind: "control", side: "right" },
  rctrl: { kind: "control", side: "right" },

  control: { kind: "control", side: "either" },
  ctrl: { kind: "control", side: "either" },
  "⌃": { kind: "control", side: "either" },
};

const NAMED_KEYS: Record<string, KeyMatcher> = {
  space: { code: "Space", key: " " },
  tab: { code: "Tab", key: "tab" },
  enter: { code: "Enter", key: "enter" },
  return: { code: "Enter", key: "enter" },
  backspace: { code: "Backspace", key: "backspace" },
  delete: { code: "Delete", key: "delete" },
  escape: { code: "Escape", key: "escape" },
  esc: { code: "Escape", key: "escape" },
  up: { code: "ArrowUp", key: "arrowup" },
  arrowup: { code: "ArrowUp", key: "arrowup" },
  down: { code: "ArrowDown", key: "arrowdown" },
  arrowdown: { code: "ArrowDown", key: "arrowdown" },
  left: { code: "ArrowLeft", key: "arrowleft" },
  arrowleft: { code: "ArrowLeft", key: "arrowleft" },
  right: { code: "ArrowRight", key: "arrowright" },
  arrowright: { code: "ArrowRight", key: "arrowright" },
  backquote: { code: "Backquote", key: "`" },
  "`": { code: "Backquote", key: "`" },
  minus: { code: "Minus", key: "-" },
  "-": { code: "Minus", key: "-" },
  equal: { code: "Equal", key: "=" },
  "=": { code: "Equal", key: "=" },
  bracketleft: { code: "BracketLeft", key: "[" },
  "[": { code: "BracketLeft", key: "[" },
  bracketright: { code: "BracketRight", key: "]" },
  "]": { code: "BracketRight", key: "]" },
  backslash: { code: "Backslash", key: "\\" },
  "\\": { code: "Backslash", key: "\\" },
  semicolon: { code: "Semicolon", key: ";" },
  ";": { code: "Semicolon", key: ";" },
  quote: { code: "Quote", key: "'" },
  "'": { code: "Quote", key: "'" },
  comma: { code: "Comma", key: "," },
  ",": { code: "Comma", key: "," },
  period: { code: "Period", key: "." },
  ".": { code: "Period", key: "." },
  slash: { code: "Slash", key: "/" },
  "/": { code: "Slash", key: "/" },
};

function parseKeyToken(token: string): KeyMatcher | null {
  const lower = token.toLowerCase();
  if (lower in NAMED_KEYS) return NAMED_KEYS[lower]!;
  if (/^[a-z]$/.test(lower)) {
    return { code: `Key${lower.toUpperCase()}`, key: lower };
  }
  if (/^[0-9]$/.test(lower)) {
    return { code: `Digit${lower}`, key: lower };
  }
  const keyCode = /^key([a-z])$/.exec(lower);
  if (keyCode) {
    return { code: `Key${keyCode[1]!.toUpperCase()}`, key: keyCode[1]! };
  }
  const digitCode = /^digit([0-9])$/.exec(lower);
  if (digitCode) {
    return { code: `Digit${digitCode[1]!}`, key: digitCode[1]! };
  }
  const fnKey = /^f([1-9]|1[0-9]|2[0-4])$/.exec(lower);
  if (fnKey) {
    return { code: `F${fnKey[1]!}`, key: `f${fnKey[1]!}` };
  }
  return null;
}

/**
 * Parses a chord specification into ordered steps, or returns null if invalid.
 *
 * Steps are separated by whitespace; keys held together within a step are
 * joined with `+`. Examples: `AltLeft AltLeft`, `AltLeft Space`,
 * `Meta+K Meta+K`, `AltLeft+ShiftLeft AltLeft+ShiftLeft`.
 *
 * Single-step chords require either two or more modifiers or a modifier with a
 * key, so a bare key or single modifier press cannot hijack typing or accents.
 */
export function parseChord(input: string): ChordStep[] | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const rawSteps = trimmed.split(/\s+/);
  if (rawSteps.length > MAX_CHORD_STEPS) return null;

  const steps: ChordStep[] = [];
  for (const rawStep of rawSteps) {
    const parts = rawStep.split("+");
    if (parts.some((part) => part.length === 0)) return null;

    const modifiers: ModifierRequirement[] = [];
    let key: KeyMatcher | null = null;

    for (const part of parts) {
      const mod = MODIFIER_ALIASES[part.toLowerCase()];
      if (mod) {
        // Reject exact duplicates or mixing an unsided modifier with a sided one of the same kind.
        if (
          modifiers.some(
            (existing) =>
              existing.kind === mod.kind &&
              (existing.side === mod.side ||
                existing.side === "either" ||
                mod.side === "either"),
          )
        ) {
          return null;
        }
        modifiers.push(mod);
        continue;
      }
      if (key !== null) return null;
      const parsedKey = parseKeyToken(part);
      if (!parsedKey) return null;
      key = parsedKey;
    }

    if (modifiers.length === 0 && key === null) return null;
    steps.push({ modifiers, key });
  }

  if (steps.length === 1) {
    const only = steps[0]!;
    if (only.modifiers.length === 0) return null;
    if (only.key === null && only.modifiers.length < 2) return null;
  }

  return steps;
}

export function sanitizeDoublePressKey(value: unknown): DoublePressKey {
  return DOUBLE_PRESS_KEYS.find((key) => key === value) ?? DEFAULT_DOUBLE_PRESS_KEY;
}

export function sanitizeDoublePressDelayMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_DOUBLE_PRESS_DELAY_MS;
  }
  return Math.min(
    MAX_DOUBLE_PRESS_DELAY_MS,
    Math.max(MIN_DOUBLE_PRESS_DELAY_MS, Math.round(value)),
  );
}

/** Compiles the active double-press setting into its chord steps. */
export function resolveDoublePressChord(
  key: DoublePressKey,
  customChord: unknown,
): ChordStep[] {
  if (key === "custom" && typeof customChord === "string") {
    const parsed = parseChord(customChord);
    if (parsed) return parsed;
  }
  const modifier =
    key === "custom" ? PRESET_MODIFIER[DEFAULT_DOUBLE_PRESS_KEY] : PRESET_MODIFIER[key];
  const step: ChordStep = { modifiers: [modifier], key: null };
  return [step, step];
}

export type ChordKeyEvent = {
  key: string;
  code: string;
  location?: number;
  repeat?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  ctrlKey?: boolean;
};

const MODIFIER_CODE_MAP: Record<string, ModifierRequirement> = {
  AltLeft: { kind: "alt", side: "left" },
  AltRight: { kind: "alt", side: "right" },
  MetaLeft: { kind: "meta", side: "left" },
  MetaRight: { kind: "meta", side: "right" },
  ShiftLeft: { kind: "shift", side: "left" },
  ShiftRight: { kind: "shift", side: "right" },
  ControlLeft: { kind: "control", side: "left" },
  ControlRight: { kind: "control", side: "right" },
};

const MODIFIER_KEY_MAP: Record<string, ModifierKind> = {
  Alt: "alt",
  Meta: "meta",
  Shift: "shift",
  Control: "control",
};

function modifierFromEvent(event: ChordKeyEvent): ModifierRequirement | null {
  if (event.code && event.code in MODIFIER_CODE_MAP) {
    return MODIFIER_CODE_MAP[event.code]!;
  }
  const kind = MODIFIER_KEY_MAP[event.key];
  if (!kind) return null;
  const side: ModifierSide =
    event.location === 1 ? "left" : event.location === 2 ? "right" : "either";
  return { kind, side };
}

function eventModifierFlag(event: ChordKeyEvent, kind: ModifierKind): boolean {
  switch (kind) {
    case "alt":
      return event.altKey === true;
    case "meta":
      return event.metaKey === true;
    case "shift":
      return event.shiftKey === true;
    case "control":
      return event.ctrlKey === true;
  }
}

function matchesKey(event: ChordKeyEvent, matcher: KeyMatcher): boolean {
  if (event.code) return event.code === matcher.code;
  return event.key.toLowerCase() === matcher.key;
}

type HeldModifiers = Map<ModifierKind, Set<ModifierSide>>;

function cloneHeld(source: HeldModifiers): HeldModifiers {
  const next: HeldModifiers = new Map();
  for (const [kind, sides] of source) {
    if (sides.size > 0) next.set(kind, new Set(sides));
  }
  return next;
}

function matchesModifierRequirements(
  held: HeldModifiers,
  requirements: readonly ModifierRequirement[],
): boolean {
  // Every requirement must be satisfied.
  for (const req of requirements) {
    const sides = held.get(req.kind);
    if (!sides || sides.size === 0) return false;
    if (req.side !== "either" && !sides.has(req.side)) return false;
  }
  // No extra modifier kinds or sides may be held.
  for (const [kind, sides] of held) {
    for (const side of sides) {
      const allowed = requirements.some(
        (req) => req.kind === kind && (req.side === "either" || req.side === side),
      );
      if (!allowed) return false;
    }
  }
  return true;
}

function isModifierPrefix(
  held: HeldModifiers,
  requirements: readonly ModifierRequirement[],
): boolean {
  for (const [kind, sides] of held) {
    for (const side of sides) {
      const allowed = requirements.some(
        (req) => req.kind === kind && (req.side === "either" || req.side === side),
      );
      if (!allowed) return false;
    }
  }
  return true;
}

function hasAnyStepModifier(
  held: HeldModifiers,
  requirements: readonly ModifierRequirement[],
): boolean {
  return requirements.some((req) => {
    const sides = held.get(req.kind);
    if (!sides || sides.size === 0) return false;
    return req.side === "either" || sides.has(req.side);
  });
}

/**
 * Whether a `keyup` event releases the step that opened the ring.
 *
 * For modifier+key steps, releasing either the key or any required modifier
 * counts as releasing the opening press (macOS swallows non-modifier keyups
 * while Command is held, so Meta release is the only event that arrives).
 */
export function matchesStepRelease(event: ChordKeyEvent, step: ChordStep): boolean {
  if (step.key && matchesKey(event, step.key)) return true;
  const mod = modifierFromEvent(event);
  if (!mod) return false;
  return step.modifiers.some(
    (req) =>
      req.kind === mod.kind &&
      (req.side === "either" || mod.side === "either" || req.side === mod.side),
  );
}

type ActiveStep = {
  index: number;
  startedAt: number;
  matched: boolean;
};

export type ChordMatchResult =
  | { kind: "none" }
  | { kind: "pending" }
  | { kind: "trigger"; step: ChordStep };

const ALL_MODIFIER_KINDS: readonly ModifierKind[] = ["alt", "meta", "shift", "control"];

/**
 * Tracks keyboard presses against a compiled chord and fires on the final
 * step's `keydown` when each preceding step completed cleanly within `delayMs`.
 */
export class ChordMatcher {
  private readonly held: HeldModifiers = new Map();
  /** Tracks which modifier kinds set their native boolean flag on keydown. */
  private readonly sawNativeFlag = new Set<ModifierKind>();
  private completedSteps = 0;
  private lastStepCompletedAt: number | null = null;
  private activeStep: ActiveStep | null = null;

  constructor(
    private readonly steps: readonly ChordStep[],
    private readonly delayMs: number,
  ) {}

  onKeyDown(event: ChordKeyEvent, now: number): ChordMatchResult {
    if (event.repeat) return { kind: "none" };
    const mod = modifierFromEvent(event);

    // Evict stale modifier entries in real browsers when a missed keyup left
    // one behind, without breaking synthetic events that omit modifier flags.
    for (const kind of ALL_MODIFIER_KINDS) {
      if (mod?.kind === kind) {
        if (eventModifierFlag(event, kind)) this.sawNativeFlag.add(kind);
        continue;
      }
      if (this.sawNativeFlag.has(kind) && !eventModifierFlag(event, kind)) {
        this.held.delete(kind);
      }
    }

    if (mod) {
      let sides = this.held.get(mod.kind);
      if (!sides) {
        sides = new Set();
        this.held.set(mod.kind, sides);
      }
      sides.add(mod.side);
    }

    const effectiveHeld = cloneHeld(this.held);
    for (const kind of ALL_MODIFIER_KINDS) {
      if (eventModifierFlag(event, kind) && !effectiveHeld.get(kind)?.size) {
        effectiveHeld.set(kind, new Set(["either"]));
      }
    }

    if (
      this.completedSteps > 0 &&
      this.lastStepCompletedAt !== null &&
      now - this.lastStepCompletedAt > this.delayMs
    ) {
      this.resetProgress();
    }

    const targetIndex = this.activeStep ? this.activeStep.index : this.completedSteps;
    const result = this.tryMatchStep(targetIndex, event, mod, effectiveHeld, now);
    if (result !== null) return result;

    // A non-matching key breaks the in-progress sequence; if we weren't already
    // at step 0, allow this press to begin a fresh sequence from step 0.
    this.resetProgress();
    if (targetIndex > 0) {
      const restarted = this.tryMatchStep(0, event, mod, effectiveHeld, now);
      if (restarted !== null) return restarted;
    }
    return { kind: "none" };
  }

  onKeyUp(event: ChordKeyEvent, now: number): void {
    const mod = modifierFromEvent(event);
    if (mod) {
      const sides = this.held.get(mod.kind);
      if (sides) {
        if (mod.side === "either") sides.clear();
        else sides.delete(mod.side);
        if (sides.size === 0) this.held.delete(mod.kind);
      }
    }

    if (!this.activeStep) return;
    const step = this.steps[this.activeStep.index]!;

    if (!this.activeStep.matched) {
      if (!hasAnyStepModifier(this.held, step.modifiers)) {
        this.activeStep = null;
      }
      return;
    }

    if (step.key === null) {
      if (!hasAnyStepModifier(this.held, step.modifiers)) {
        const maxHold = Math.max(this.delayMs, MIN_TAP_HOLD_MS);
        if (now - this.activeStep.startedAt <= maxHold) {
          this.completedSteps = this.activeStep.index + 1;
          this.lastStepCompletedAt = now;
        } else {
          this.completedSteps = 0;
          this.lastStepCompletedAt = null;
        }
        this.activeStep = null;
      }
      return;
    }

    if (matchesStepRelease(event, step)) {
      this.completedSteps = this.activeStep.index + 1;
      this.lastStepCompletedAt = now;
      this.activeStep = null;
    }
  }

  /** A pointer click while holding a modifier (e.g. Option-click) is not a bare tap. */
  onPointerDown(): void {
    this.resetProgress();
  }

  onBlur(): void {
    this.held.clear();
    this.resetProgress();
  }

  resetProgress(): void {
    this.completedSteps = 0;
    this.lastStepCompletedAt = null;
    this.activeStep = null;
  }

  private tryMatchStep(
    index: number,
    event: ChordKeyEvent,
    mod: ModifierRequirement | null,
    effectiveHeld: HeldModifiers,
    now: number,
  ): ChordMatchResult | null {
    const step = this.steps[index];
    if (!step) return null;

    if (step.key === null) {
      if (!mod) return null;
      if (matchesModifierRequirements(effectiveHeld, step.modifiers)) {
        if (index === this.steps.length - 1) {
          this.resetProgress();
          return { kind: "trigger", step };
        }
        this.activeStep = {
          index,
          startedAt: this.activeStep?.startedAt ?? now,
          matched: true,
        };
        return { kind: "pending" };
      }
      if (isModifierPrefix(effectiveHeld, step.modifiers)) {
        this.activeStep = {
          index,
          startedAt: this.activeStep?.startedAt ?? now,
          matched: false,
        };
        return { kind: "pending" };
      }
      return null;
    }

    if (mod) {
      if (step.modifiers.length > 0 && isModifierPrefix(effectiveHeld, step.modifiers)) {
        this.activeStep = {
          index,
          startedAt: this.activeStep?.startedAt ?? now,
          matched: false,
        };
        return { kind: "pending" };
      }
      return null;
    }

    if (matchesKey(event, step.key) && matchesModifierRequirements(effectiveHeld, step.modifiers)) {
      if (index === this.steps.length - 1) {
        this.resetProgress();
        return { kind: "trigger", step };
      }
      this.activeStep = {
        index,
        startedAt: this.activeStep?.startedAt ?? now,
        matched: true,
      };
      return { kind: "pending" };
    }

    return null;
  }
}
