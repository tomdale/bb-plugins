import { describe, expect, it } from "vitest";
import {
  CHORD_PRESETS,
  ChordMatcher,
  DEFAULT_DOUBLE_PRESS_DELAY_MS,
  DEFAULT_DOUBLE_PRESS_KEY,
  formatChordSteps,
  keyMatcherFromEvent,
  matchesStepRelease,
  parseChord,
  resolveDoublePressChord,
  sanitizeChordString,
  sanitizeDoublePressDelayMs,
  sanitizeDoublePressKey,
  serializeChord,
  type ChordKeyEvent,
} from "./chord";

function keyEvent(
  code: string,
  key: string,
  extra: Partial<ChordKeyEvent> = {},
): ChordKeyEvent {
  return { code, key, ...extra };
}

describe("parseChord", () => {
  it("parses sided and unsided double-presses and multi-step chords", () => {
    expect(parseChord("AltLeft AltLeft")).toEqual([
      { modifiers: [{ kind: "alt", side: "left" }], key: null },
      { modifiers: [{ kind: "alt", side: "left" }], key: null },
    ]);
    expect(parseChord("left-option Space")).toEqual([
      { modifiers: [{ kind: "alt", side: "left" }], key: null },
      { modifiers: [], key: { code: "Space", key: " " } },
    ]);
    expect(parseChord("Meta+K Meta+K")).toEqual([
      { modifiers: [{ kind: "meta", side: "either" }], key: { code: "KeyK", key: "k" } },
      { modifiers: [{ kind: "meta", side: "either" }], key: { code: "KeyK", key: "k" } },
    ]);
    expect(parseChord("AltLeft+AltRight")).toEqual([
      {
        modifiers: [
          { kind: "alt", side: "left" },
          { kind: "alt", side: "right" },
        ],
        key: null,
      },
    ]);
    expect(parseChord("Ctrl+Shift+P")).toEqual([
      {
        modifiers: [
          { kind: "control", side: "either" },
          { kind: "shift", side: "either" },
        ],
        key: { code: "KeyP", key: "p" },
      },
    ]);
  });

  it("rejects empty, malformed, duplicate-modifier, or bare single-press chords", () => {
    for (const bad of [
      "",
      "   ",
      "AltLeft",
      "Space",
      "K",
      "AltLeft+",
      "+K",
      "AltLeft++K",
      "A+B",
      "AltLeft+AltLeft",
      "Alt+AltLeft",
      "UnknownKey UnknownKey",
      "AltLeft AltLeft AltLeft AltLeft AltLeft",
    ]) {
      expect(parseChord(bad), bad).toBeNull();
    }
  });
});

describe("double-press setting sanitization", () => {
  it("sanitizes keys, delays, and custom chords field-by-field", () => {
    expect(sanitizeDoublePressKey("left-option")).toBe("left-option");
    expect(sanitizeDoublePressKey("right-command")).toBe("right-command");
    expect(sanitizeDoublePressKey("custom")).toBe("custom");
    expect(sanitizeDoublePressKey("bogus")).toBe(DEFAULT_DOUBLE_PRESS_KEY);
    expect(sanitizeDoublePressKey(undefined)).toBe(DEFAULT_DOUBLE_PRESS_KEY);

    expect(sanitizeDoublePressDelayMs(250)).toBe(250);
    expect(sanitizeDoublePressDelayMs(50)).toBe(100);
    expect(sanitizeDoublePressDelayMs(5000)).toBe(1500);
    expect(sanitizeDoublePressDelayMs(undefined)).toBe(DEFAULT_DOUBLE_PRESS_DELAY_MS);
    expect(sanitizeDoublePressDelayMs(Number.NaN)).toBe(DEFAULT_DOUBLE_PRESS_DELAY_MS);

    expect(resolveDoublePressChord("right-option", "ignored")).toEqual([
      { modifiers: [{ kind: "alt", side: "right" }], key: null },
      { modifiers: [{ kind: "alt", side: "right" }], key: null },
    ]);
    expect(resolveDoublePressChord("custom", "AltLeft Space")).toEqual([
      { modifiers: [{ kind: "alt", side: "left" }], key: null },
      { modifiers: [], key: { code: "Space", key: " " } },
    ]);
    // Falls back cleanly to Left Option double-press when custom chord is invalid.
    expect(resolveDoublePressChord("custom", "not valid +")).toEqual([
      { modifiers: [{ kind: "alt", side: "left" }], key: null },
      { modifiers: [{ kind: "alt", side: "left" }], key: null },
    ]);

    expect(sanitizeChordString("left-option Space")).toBe("AltLeft Space");
    expect(sanitizeChordString("invalid +")).toBe("AltLeft AltLeft");

    for (const preset of CHORD_PRESETS) {
      const parsed = parseChord(preset.chord);
      expect(parsed).not.toBeNull();
      expect(serializeChord(parsed!)).toBe(preset.chord);
    }
    expect(formatChordSteps(parseChord("AltLeft AltLeft")!)).toEqual([
      "Left Option",
      "Left Option",
    ]);
    expect(formatChordSteps(parseChord("Meta+K Space")!)).toEqual([
      "Command + K",
      "Space",
    ]);
    expect(keyMatcherFromEvent(keyEvent("Space", " "))).toEqual({
      code: "Space",
      key: " ",
    });
    expect(keyMatcherFromEvent(keyEvent("AltLeft", "Alt"))).toBeNull();
  });
});

describe("ChordMatcher", () => {
  const altLeft = keyEvent("AltLeft", "Alt", { altKey: true });
  const altLeftUp = keyEvent("AltLeft", "Alt", { altKey: false });
  const altRight = keyEvent("AltRight", "Alt", { altKey: true });
  const altRightUp = keyEvent("AltRight", "Alt", { altKey: false });

  it("triggers on the second keydown of Left Option within the allowed delay", () => {
    const matcher = new ChordMatcher(resolveDoublePressChord("left-option", null), 350);
    expect(matcher.onKeyDown(altLeft, 0)).toEqual({ kind: "pending" });
    matcher.onKeyUp(altLeftUp, 70);
    const result = matcher.onKeyDown(altLeft, 250);
    expect(result.kind).toBe("trigger");
    if (result.kind === "trigger") {
      expect(matchesStepRelease(altLeftUp, result.step)).toBe(true);
      expect(matchesStepRelease(altRightUp, result.step)).toBe(false);
    }
  });

  it("distinguishes Left Option from Right Option, and accepts both for Either Option", () => {
    const leftOnly = new ChordMatcher(resolveDoublePressChord("left-option", null), 350);
    expect(leftOnly.onKeyDown(altRight, 0)).toEqual({ kind: "none" });
    leftOnly.onKeyUp(altRightUp, 60);
    expect(leftOnly.onKeyDown(altRight, 150)).toEqual({ kind: "none" });

    const either = new ChordMatcher(resolveDoublePressChord("option", null), 350);
    expect(either.onKeyDown(altLeft, 0)).toEqual({ kind: "pending" });
    either.onKeyUp(altLeftUp, 60);
    expect(either.onKeyDown(altRight, 180).kind).toBe("trigger");
  });

  it("respects the allowed delay window and treats an expired tap as the start of a new pair", () => {
    const matcher = new ChordMatcher(resolveDoublePressChord("left-option", null), 200);
    expect(matcher.onKeyDown(altLeft, 0)).toEqual({ kind: "pending" });
    matcher.onKeyUp(altLeftUp, 60);
    // 261 - 60 = 201ms > 200ms -> expires, starts fresh as tap 1.
    expect(matcher.onKeyDown(altLeft, 261)).toEqual({ kind: "pending" });
    matcher.onKeyUp(altLeftUp, 310);
    // 450 - 310 = 140ms <= 200ms -> triggers!
    expect(matcher.onKeyDown(altLeft, 450).kind).toBe("trigger");
  });

  it("ignores long holds and key repeats", () => {
    const matcher = new ChordMatcher(resolveDoublePressChord("left-option", null), 300);
    expect(matcher.onKeyDown(altLeft, 0)).toEqual({ kind: "pending" });
    expect(matcher.onKeyDown({ ...altLeft, repeat: true }, 100)).toEqual({ kind: "none" });
    // Held for 600ms before release -> hold, not a tap.
    matcher.onKeyUp(altLeftUp, 600);
    expect(matcher.onKeyDown(altLeft, 680)).toEqual({ kind: "pending" });
  });

  it("does not trigger on repeated Option+key chords or Option-clicks", () => {
    const matcher = new ChordMatcher(resolveDoublePressChord("left-option", null), 350);
    // Option+ArrowLeft twice quickly.
    matcher.onKeyDown(altLeft, 0);
    matcher.onKeyDown(keyEvent("ArrowLeft", "ArrowLeft", { altKey: true }), 20);
    matcher.onKeyUp(keyEvent("ArrowLeft", "ArrowLeft", { altKey: true }), 40);
    matcher.onKeyUp(altLeftUp, 60);
    expect(matcher.onKeyDown(altLeft, 120)).toEqual({ kind: "pending" });
    matcher.onKeyDown(keyEvent("ArrowLeft", "ArrowLeft", { altKey: true }), 140);
    matcher.onKeyUp(keyEvent("ArrowLeft", "ArrowLeft", { altKey: true }), 160);
    matcher.onKeyUp(altLeftUp, 180);

    // Option-click twice quickly.
    matcher.onKeyDown(altLeft, 300);
    matcher.onPointerDown();
    matcher.onKeyUp(altLeftUp, 350);
    expect(matcher.onKeyDown(altLeft, 420)).toEqual({ kind: "pending" });
  });

  it("matches leader sequences and restarts cleanly on an aborted sequence", () => {
    const matcher = new ChordMatcher(parseChord("AltLeft Space")!, 350);
    expect(matcher.onKeyDown(altLeft, 0)).toEqual({ kind: "pending" });
    matcher.onKeyUp(altLeftUp, 50);
    // User taps AltLeft again instead of Space -> restarts at step 0.
    expect(matcher.onKeyDown(altLeft, 120)).toEqual({ kind: "pending" });
    matcher.onKeyUp(altLeftUp, 170);
    // Now Space completes the sequence.
    const result = matcher.onKeyDown(keyEvent("Space", " "), 250);
    expect(result.kind).toBe("trigger");
    if (result.kind === "trigger") {
      expect(matchesStepRelease(keyEvent("Space", " "), result.step)).toBe(true);
    }
  });

  it("matches modifier+key double-presses whether Meta is held or released, including macOS Meta keyup", () => {
    const steps = parseChord("Meta+K Meta+K")!;
    const metaDown = keyEvent("MetaLeft", "Meta", { metaKey: true });
    const metaUp = keyEvent("MetaLeft", "Meta", { metaKey: false });
    const kDown = keyEvent("KeyK", "k", { metaKey: true });
    const kUp = keyEvent("KeyK", "k", { metaKey: true });

    // Holding Meta while tapping K twice.
    const heldMeta = new ChordMatcher(steps, 350);
    expect(heldMeta.onKeyDown(metaDown, 0)).toEqual({ kind: "pending" });
    expect(heldMeta.onKeyDown(kDown, 30)).toEqual({ kind: "pending" });
    heldMeta.onKeyUp(kUp, 80);
    expect(heldMeta.onKeyDown(kDown, 180).kind).toBe("trigger");

    // macOS quirk: KeyK keyup is swallowed while Meta is held, only Meta keyup fires.
    const macMeta = new ChordMatcher(steps, 350);
    expect(macMeta.onKeyDown(metaDown, 0)).toEqual({ kind: "pending" });
    expect(macMeta.onKeyDown(kDown, 30)).toEqual({ kind: "pending" });
    macMeta.onKeyUp(metaUp, 90);
    expect(macMeta.onKeyDown(metaDown, 180)).toEqual({ kind: "pending" });
    const triggered = macMeta.onKeyDown(kDown, 210);
    expect(triggered.kind).toBe("trigger");
    if (triggered.kind === "trigger") {
      expect(matchesStepRelease(metaUp, triggered.step)).toBe(true);
    }
  });

  it("matches simultaneous multi-modifier chords", () => {
    const matcher = new ChordMatcher(parseChord("AltLeft+ShiftLeft AltLeft+ShiftLeft")!, 350);
    const shiftLeft = keyEvent("ShiftLeft", "Shift", { altKey: true, shiftKey: true });
    const shiftLeftUp = keyEvent("ShiftLeft", "Shift", { altKey: true, shiftKey: false });

    expect(matcher.onKeyDown(altLeft, 0)).toEqual({ kind: "pending" });
    expect(matcher.onKeyDown(shiftLeft, 20)).toEqual({ kind: "pending" });
    matcher.onKeyUp(shiftLeftUp, 70);
    matcher.onKeyUp(altLeftUp, 85);

    expect(matcher.onKeyDown(altLeft, 200)).toEqual({ kind: "pending" });
    expect(matcher.onKeyDown(shiftLeft, 220).kind).toBe("trigger");
  });

  it("resets held and pending state on blur", () => {
    const matcher = new ChordMatcher(resolveDoublePressChord("left-option", null), 350);
    matcher.onKeyDown(altLeft, 0);
    matcher.onKeyUp(altLeftUp, 50);
    matcher.onBlur();
    expect(matcher.onKeyDown(altLeft, 120)).toEqual({ kind: "pending" });
  });

  it("identifies key repeats of an already-matched active step", () => {
    const matcher = new ChordMatcher(parseChord("Meta+K Meta+K")!, 350);
    const metaDown = keyEvent("MetaLeft", "Meta", { metaKey: true });
    const kDown = keyEvent("KeyK", "k", { metaKey: true });
    const kRepeat = keyEvent("KeyK", "k", { metaKey: true, repeat: true });
    const aRepeat = keyEvent("KeyA", "a", { metaKey: true, repeat: true });

    matcher.onKeyDown(metaDown, 0);
    expect(matcher.isRepeatingStep(kRepeat)).toBe(false);
    expect(matcher.onKeyDown(kDown, 20)).toEqual({ kind: "pending" });
    expect(matcher.isRepeatingStep(kRepeat)).toBe(true);
    expect(matcher.isRepeatingStep(kDown)).toBe(false);
    expect(matcher.isRepeatingStep(aRepeat)).toBe(false);
    matcher.onKeyUp(keyEvent("KeyK", "k", { metaKey: true }), 80);
    expect(matcher.isRepeatingStep(kRepeat)).toBe(false);
  });
});
