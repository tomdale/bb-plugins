// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  DEFAULT_TRIGGER_CONFIG,
  sanitizeTriggerConfig,
  type TriggerConfig,
  type TriggerConfigPatch,
} from "./trigger-config";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const app = await loadPluginApp(() => import("./app"));

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // Radix Select uses pointer capture / scrollIntoView in jsdom.
  if (!HTMLElement.prototype.hasPointerCapture) {
    HTMLElement.prototype.hasPointerCapture = () => false;
  }
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderTriggerSettings({
  initial = DEFAULT_TRIGGER_CONFIG,
  hold = false,
}: {
  initial?: Partial<TriggerConfig>;
  hold?: boolean;
} = {}) {
  const stored = { config: sanitizeTriggerConfig(initial) };
  let release: (() => void) | null = null;
  const savedPatches: (TriggerConfigPatch | null)[] = [];
  const section = app.settingsSections.find((entry) => entry.id === "trigger")!;
  const slot = renderSlot(
    section,
    {},
    {
      rpc: {
        triggerConfig: async () => {
          if (hold && release === null) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return { config: stored.config };
        },
        setTriggerConfig: async (input) => {
          const { config } = input as { config: TriggerConfigPatch | null };
          savedPatches.push(config);
          stored.config =
            config === null
              ? DEFAULT_TRIGGER_CONFIG
              : sanitizeTriggerConfig({ ...stored.config, ...config });
          return { config: stored.config };
        },
      },
    },
  );
  if (!hold) {
    await waitFor(() =>
      expect(document.querySelector(".qa-trigger-settings")).toHaveAttribute(
        "aria-busy",
        "false",
      ),
    );
  }
  return {
    slot,
    stored,
    savedPatches,
    release: () => {
      release?.();
    },
  };
}

describe("Trigger settings", () => {
  it("disables controls until the stored trigger config finishes loading", async () => {
    const { slot, release } = await renderTriggerSettings({ hold: true });
    expect(slot.getByRole("switch", { name: "Right-click opens the menu" })).toBeDisabled();
    release();
    await waitFor(() =>
      expect(
        slot.getByRole("switch", { name: "Right-click opens the menu" }),
      ).not.toBeDisabled(),
    );
    slot.lifecycle.unmount();
  });

  it("shows only the controls relevant to each trigger mode", async () => {
    const holdView = await renderTriggerSettings({
      initial: { trigger: "hold-option" },
    });
    expect(holdView.slot.getByText("Menu trigger")).toBeInTheDocument();
    expect(holdView.slot.getByText("Right-click opens the menu")).toBeInTheDocument();
    expect(holdView.slot.queryByText("Chord")).toBeNull();
    expect(holdView.slot.queryByText("Allowed delay")).toBeNull();
    expect(holdView.slot.queryByText("Menu corner")).toBeNull();
    holdView.slot.lifecycle.unmount();

    const chordView = await renderTriggerSettings({
      initial: { trigger: "double-press", chord: "AltLeft AltLeft", chordDelayMs: 350 },
    });
    expect(chordView.slot.getByText("Chord")).toBeInTheDocument();
    expect(chordView.slot.getByText("Allowed delay")).toBeInTheDocument();
    expect(chordView.slot.queryByText("Menu corner")).toBeNull();
    expect(chordView.slot.getAllByText("Left Option")).toHaveLength(2);
    chordView.slot.lifecycle.unmount();

    const cornerView = await renderTriggerSettings({
      initial: { trigger: "corner" },
    });
    expect(cornerView.slot.getByText("Menu corner")).toBeInTheDocument();
    expect(cornerView.slot.getByText("Menu motion")).toBeInTheDocument();
    expect(cornerView.slot.getByText("Debug hover regions")).toBeInTheDocument();
    expect(cornerView.slot.queryByText("Chord")).toBeNull();
    cornerView.slot.lifecycle.unmount();
  });

  it("records a double-press and custom multi-step chord live, and cancels on Escape", async () => {
    const user = userEvent.setup();
    const { slot, stored, savedPatches } = await renderTriggerSettings({
      initial: { trigger: "double-press", chord: "AltLeft AltLeft" },
    });

    // Record AltLeft Space and save explicitly.
    await user.click(slot.getByRole("button", { name: "Record" }));
    expect(document.querySelector('[data-qa-recording="true"]')).not.toBeNull();
    await act(async () => {
      fireEvent.keyDown(window, { key: "Alt", code: "AltLeft", altKey: true });
      fireEvent.keyUp(window, { key: "Alt", code: "AltLeft", altKey: false });
      fireEvent.keyDown(window, { key: " ", code: "Space" });
      fireEvent.keyUp(window, { key: " ", code: "Space" });
    });
    expect(slot.getByText("Left Option")).toBeInTheDocument();
    expect(slot.getByText("Space")).toBeInTheDocument();

    await user.click(slot.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(stored.config.chord).toBe("AltLeft Space"));
    expect(savedPatches).toContainEqual({ chord: "AltLeft Space" });
    expect(document.querySelector('[data-qa-recording="true"]')).toBeNull();

    // Start recording again, press one key, then cancel with Escape.
    await user.click(slot.getByRole("button", { name: "Record" }));
    await act(async () => {
      fireEvent.keyDown(window, { key: "Alt", code: "AltRight", altKey: true });
      fireEvent.keyUp(window, { key: "Alt", code: "AltRight", altKey: false });
      fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    });
    expect(document.querySelector('[data-qa-recording="true"]')).toBeNull();
    expect(stored.config.chord).toBe("AltLeft Space");
    slot.lifecycle.unmount();
  });

  it("picks a preset chord and saves clamped allowed delay", async () => {
    const user = userEvent.setup();
    const { slot, stored } = await renderTriggerSettings({
      initial: { trigger: "double-press", chord: "AltLeft AltLeft", chordDelayMs: 350 },
    });

    await user.click(slot.getByRole("button", { name: "Chord presets" }));
    await user.click(slot.getByRole("menuitem", { name: "Right Option ×2" }));
    await waitFor(() => expect(stored.config.chord).toBe("AltRight AltRight"));

    const delayInput = slot.getByLabelText("Allowed delay") as HTMLInputElement;
    await user.clear(delayInput);
    await user.type(delayInput, "250{Enter}");
    await waitFor(() => expect(stored.config.chordDelayMs).toBe(250));

    // Values outside 100–1500 clamp on commit.
    await user.clear(delayInput);
    await user.type(delayInput, "50{Enter}");
    await waitFor(() => expect(stored.config.chordDelayMs).toBe(100));
    expect(delayInput.value).toBe("100");
    slot.lifecycle.unmount();
  });
});
