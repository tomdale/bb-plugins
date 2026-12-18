/**
 * The Trigger settings section: shows only the controls that apply to the
 * active Menu trigger, with a live chord recorder and preset picker for
 * double-press and multi-step chords.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  CHORD_PRESETS,
  DEFAULT_DOUBLE_PRESS_CHORD,
  MAX_DOUBLE_PRESS_DELAY_MS,
  MIN_DOUBLE_PRESS_DELAY_MS,
  formatChordSteps,
  keyMatcherFromEvent,
  modifierFromEvent,
  parseChord,
  sanitizeDoublePressDelayMs,
  serializeChord,
  type ChordStep,
  type ModifierRequirement,
} from "./chord";
import type { Corner, QuickActionMotion, QuickActionTrigger } from "./motion";
import { useTriggerConfig } from "./use-trigger-config";
import type { TriggerConfigPatch } from "./trigger-config";

const RECORD_AUTO_COMMIT_MS = 900;
const MAX_RECORDED_STEPS = 4;

function addModifierUnique(
  list: readonly ModifierRequirement[],
  next: ModifierRequirement,
): ModifierRequirement[] {
  if (list.some((item) => item.kind === next.kind && item.side === next.side)) {
    return [...list];
  }
  return [...list, next];
}

function removeModifier(
  list: readonly ModifierRequirement[],
  target: ModifierRequirement,
): ModifierRequirement[] {
  return list.filter(
    (item) =>
      !(
        item.kind === target.kind &&
        (target.side === "either" || item.side === target.side)
      ),
  );
}

export function TriggerSettings() {
  const triggerConfig = useTriggerConfig();
  const { config, loaded } = triggerConfig;
  const triggerId = useId();
  const delayId = useId();
  const cornerId = useId();
  const motionId = useId();
  const rightClickId = useId();
  const debugId = useId();

  const [recording, setRecording] = useState(false);
  const [recordedSteps, setRecordedSteps] = useState<ChordStep[]>([]);
  const [delayDraft, setDelayDraft] = useState(String(config.chordDelayMs));
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recordedStepsRef = useRef<ChordStep[]>([]);
  recordedStepsRef.current = recordedSteps;

  useEffect(() => {
    setDelayDraft(String(config.chordDelayMs));
  }, [config.chordDelayMs]);

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = null;
  }, []);

  const save = useCallback(
    (patch: TriggerConfigPatch) => {
      void triggerConfig.save(patch).catch((cause: unknown) => {
        toast.error(
          `Couldn't save trigger settings: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
        );
      });
    },
    [triggerConfig],
  );

  const stopRecording = useCallback(() => {
    clearSettleTimer();
    setRecording(false);
    setRecordedSteps([]);
  }, [clearSettleTimer]);

  const commitRecorded = useCallback(
    (steps: readonly ChordStep[]) => {
      const serialized = serializeChord(steps);
      if (parseChord(serialized) === null) return false;
      clearSettleTimer();
      setRecording(false);
      setRecordedSteps([]);
      save({ chord: serialized });
      return true;
    },
    [clearSettleTimer, save],
  );

  useEffect(() => {
    if (!recording) return;
    let heldMods: ModifierRequirement[] = [];
    let peakMods: ModifierRequirement[] = [];
    let emittedWhileHeld = false;

    const appendStep = (step: ChordStep) => {
      const next = [...recordedStepsRef.current, step].slice(0, MAX_RECORDED_STEPS);
      recordedStepsRef.current = next;
      setRecordedSteps(next);
      clearSettleTimer();
      const valid = parseChord(serializeChord(next)) !== null;
      if (!valid) return;
      if (next.length >= MAX_RECORDED_STEPS) {
        commitRecorded(next);
        return;
      }
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = null;
        commitRecorded(recordedStepsRef.current);
      }, RECORD_AUTO_COMMIT_MS);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return;
      if (
        event.key === "Escape" &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        heldMods.length === 0
      ) {
        event.preventDefault();
        event.stopPropagation();
        stopRecording();
        return;
      }
      const mod = modifierFromEvent(event);
      if (mod) {
        event.preventDefault();
        event.stopPropagation();
        clearSettleTimer();
        heldMods = addModifierUnique(heldMods, mod);
        peakMods = addModifierUnique(peakMods, mod);
        return;
      }
      const key = keyMatcherFromEvent(event);
      if (!key) return;
      event.preventDefault();
      event.stopPropagation();
      emittedWhileHeld = heldMods.length > 0;
      appendStep({ modifiers: [...heldMods], key });
    };

    const onKeyUp = (event: KeyboardEvent) => {
      const mod = modifierFromEvent(event);
      if (!mod) return;
      event.preventDefault();
      event.stopPropagation();
      heldMods = removeModifier(heldMods, mod);
      if (heldMods.length === 0) {
        const captured = peakMods;
        const alreadyEmitted = emittedWhileHeld;
        peakMods = [];
        emittedWhileHeld = false;
        if (!alreadyEmitted && captured.length > 0) {
          appendStep({ modifiers: captured, key: null });
        }
      }
    };

    const onBlur = () => {
      heldMods = [];
      peakMods = [];
      emittedWhileHeld = false;
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      clearSettleTimer();
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [clearSettleTimer, commitRecorded, recording, stopRecording]);

  const parsedCurrent = useMemo(
    () => parseChord(config.chord) ?? parseChord(DEFAULT_DOUBLE_PRESS_CHORD)!,
    [config.chord],
  );
  const displayedLabels = useMemo(
    () => formatChordSteps(recording ? recordedSteps : parsedCurrent),
    [parsedCurrent, recordedSteps, recording],
  );
  const recordedValid = useMemo(
    () => recordedSteps.length > 0 && parseChord(serializeChord(recordedSteps)) !== null,
    [recordedSteps],
  );

  const commitDelay = () => {
    const parsed = Number(delayDraft.trim());
    const next = sanitizeDoublePressDelayMs(
      delayDraft.trim() === "" ? Number.NaN : parsed,
    );
    setDelayDraft(String(next));
    if (next !== config.chordDelayMs) save({ chordDelayMs: next });
  };

  const onDelayKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.currentTarget.blur();
      commitDelay();
    }
  };

  return (
    <div
      className="qa-trigger-settings"
      aria-busy={!loaded}
      data-qa-recording={recording ? "true" : undefined}
    >
      <div className="qa-setting-row">
        <label className="qa-setting-label" htmlFor={triggerId}>
          Menu trigger
        </label>
        <div className="qa-setting-control">
          <Select
            value={config.trigger}
            disabled={!loaded}
            onValueChange={(value) => {
              stopRecording();
              save({ trigger: value as QuickActionTrigger });
            }}
          >
            <SelectTrigger id={triggerId} className="qa-setting-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="hold-option">Hold Option at the pointer</SelectItem>
              <SelectItem value="double-press">Double-press or chord</SelectItem>
              <SelectItem value="corner">Corner button</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {config.trigger === "double-press" ? (
        <>
          <div className="qa-setting-row">
            <div className="qa-setting-meta">
              <span className="qa-setting-label">Chord</span>
              {recording ? (
                <span className="qa-setting-hint" role="status">
                  {recordedSteps.length === 0
                    ? "Press a double-press or chord. Esc cancels."
                    : recordedValid
                      ? "Pause to save, or press another key."
                      : "Press again or add another key. Esc cancels."}
                </span>
              ) : null}
            </div>
            <div className="qa-setting-control qa-chord-control">
              <div
                className="qa-chord-display"
                data-recording={recording ? "true" : "false"}
                aria-label="Active chord"
              >
                {displayedLabels.length > 0 ? (
                  displayedLabels.map((label, index) => (
                    <kbd key={`${label}-${index}`} className="qa-kbd">
                      {label}
                    </kbd>
                  ))
                ) : (
                  <span className="qa-chord-placeholder">Listening…</span>
                )}
              </div>
              {recording ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!recordedValid}
                    onClick={() => commitRecorded(recordedSteps)}
                  >
                    Save
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={stopRecording}
                  >
                    Cancel
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!loaded}
                    onClick={() => {
                      setRecordedSteps([]);
                      setRecording(true);
                    }}
                  >
                    Record
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!loaded}
                        aria-label="Chord presets"
                      >
                        Presets
                        <Icon name="ChevronDown" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" mobileTitle="Chord presets">
                      {CHORD_PRESETS.map((preset) => (
                        <DropdownMenuItem
                          key={preset.id}
                          onSelect={() => save({ chord: preset.chord })}
                        >
                          <span className="qa-preset-check" aria-hidden="true">
                            {config.chord === preset.chord ? (
                              <Icon name="Check" />
                            ) : null}
                          </span>
                          {preset.label}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              )}
            </div>
          </div>

          <div className="qa-setting-row">
            <label className="qa-setting-label" htmlFor={delayId}>
              Allowed delay
            </label>
            <div className="qa-setting-control qa-delay-control">
              <Input
                id={delayId}
                type="number"
                inputMode="numeric"
                min={MIN_DOUBLE_PRESS_DELAY_MS}
                max={MAX_DOUBLE_PRESS_DELAY_MS}
                step={25}
                value={delayDraft}
                disabled={!loaded}
                className="qa-delay-input"
                onChange={(event) => setDelayDraft(event.target.value)}
                onBlur={commitDelay}
                onKeyDown={onDelayKeyDown}
              />
              <span className="qa-setting-unit">ms</span>
            </div>
          </div>
        </>
      ) : null}

      {config.trigger === "corner" ? (
        <>
          <div className="qa-setting-row">
            <label className="qa-setting-label" htmlFor={cornerId}>
              Menu corner
            </label>
            <div className="qa-setting-control">
              <Select
                value={config.corner}
                disabled={!loaded}
                onValueChange={(value) => save({ corner: value as Corner })}
              >
                <SelectTrigger id={cornerId} className="qa-setting-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="bottom-left">Bottom left</SelectItem>
                  <SelectItem value="bottom-right">Bottom right</SelectItem>
                  <SelectItem value="top-left">Top left</SelectItem>
                  <SelectItem value="top-right">Top right</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="qa-setting-row">
            <label className="qa-setting-label" htmlFor={motionId}>
              Menu motion
            </label>
            <div className="qa-setting-control">
              <Select
                value={config.motion}
                disabled={!loaded}
                onValueChange={(value) =>
                  save({ motion: value as QuickActionMotion })
                }
              >
                <SelectTrigger id={motionId} className="qa-setting-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ring">Ring bloom</SelectItem>
                  <SelectItem value="arc">Arc spring</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="qa-setting-row">
            <label className="qa-setting-label" htmlFor={debugId}>
              Debug hover regions
            </label>
            <div className="qa-setting-control">
              <Switch
                id={debugId}
                size="default"
                checked={config.debugRegions}
                disabled={!loaded}
                onCheckedChange={(checked) => save({ debugRegions: checked })}
              />
            </div>
          </div>
        </>
      ) : null}

      <div className="qa-setting-row">
        <label className="qa-setting-label" htmlFor={rightClickId}>
          Right-click opens the menu
        </label>
        <div className="qa-setting-control">
          <Switch
            id={rightClickId}
            size="default"
            checked={config.rightClick}
            disabled={!loaded}
            onCheckedChange={(checked) => save({ rightClick: checked })}
          />
        </div>
      </div>
    </div>
  );
}
