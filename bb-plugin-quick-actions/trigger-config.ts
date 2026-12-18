/**
 * Quick Actions trigger configuration, shared by the server (which persists it
 * in KV and broadcasts updates across windows) and the app (overlay and
 * Trigger settings section).
 */
import { z } from "zod";
import {
  DEFAULT_DOUBLE_PRESS_CHORD,
  DEFAULT_DOUBLE_PRESS_DELAY_MS,
  MAX_DOUBLE_PRESS_DELAY_MS,
  MIN_DOUBLE_PRESS_DELAY_MS,
  parseChord,
  sanitizeChordString,
  sanitizeDoublePressDelayMs,
} from "./chord";
import {
  CORNERS,
  MOTIONS,
  TRIGGERS,
  sanitizeCorner,
  sanitizeMotion,
  sanitizeRightClick,
  sanitizeTrigger,
  type Corner,
  type QuickActionMotion,
  type QuickActionTrigger,
} from "./motion";

/** The realtime channel the server publishes on when trigger settings change. */
export const TRIGGER_CONFIG_CHANNEL = "trigger-config";

export type TriggerConfig = {
  trigger: QuickActionTrigger;
  chord: string;
  chordDelayMs: number;
  rightClick: boolean;
  corner: Corner;
  motion: QuickActionMotion;
  debugRegions: boolean;
};

export type TriggerConfigPatch = Partial<TriggerConfig>;

export const DEFAULT_TRIGGER_CONFIG: TriggerConfig = {
  trigger: "hold-option",
  chord: DEFAULT_DOUBLE_PRESS_CHORD,
  chordDelayMs: DEFAULT_DOUBLE_PRESS_DELAY_MS,
  rightClick: true,
  corner: "bottom-left",
  motion: "ring",
  debugRegions: false,
};

const chordStringSchema = z
  .string()
  .refine(
    (value) => parseChord(value) !== null,
    "Use 1 to 4 space-separated presses like AltLeft AltLeft, AltLeft Space, or Meta+K Meta+K.",
  );

export const triggerConfigSchema = z.object({
  trigger: z.enum(TRIGGERS),
  chord: chordStringSchema,
  chordDelayMs: z
    .number()
    .int()
    .min(MIN_DOUBLE_PRESS_DELAY_MS)
    .max(MAX_DOUBLE_PRESS_DELAY_MS),
  rightClick: z.boolean(),
  corner: z.enum(CORNERS),
  motion: z.enum(MOTIONS),
  debugRegions: z.boolean(),
});

export const triggerConfigPatchSchema = triggerConfigSchema.partial().strict();

/** Sanitizes a stored record field-by-field so one bad field never drops the rest. */
export function sanitizeTriggerConfig(stored: unknown): TriggerConfig {
  const record =
    stored && typeof stored === "object"
      ? (stored as Record<string, unknown>)
      : {};
  return {
    trigger: sanitizeTrigger(record.trigger),
    chord: sanitizeChordString(record.chord),
    chordDelayMs: sanitizeDoublePressDelayMs(record.chordDelayMs),
    rightClick: sanitizeRightClick(record.rightClick),
    corner: sanitizeCorner(record.corner),
    motion: sanitizeMotion(record.motion),
    debugRegions: record.debugRegions === true,
  };
}
