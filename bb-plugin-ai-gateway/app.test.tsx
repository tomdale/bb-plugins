// @vitest-environment jsdom
import { fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { beforeAll, describe, expect, it, vi } from "vitest";

beforeAll(() => {
  if (typeof Element !== "undefined") {
    Element.prototype.scrollIntoView ??= () => {};
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => {};
  }
  if (typeof window !== "undefined" && !window.matchMedia) {
    window.matchMedia = () =>
      ({
        matches: false,
        media: "",
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList;
  }
});

describe("ai-gateway settings UI", () => {
  it("loads model config, opens Other… dialog, filters models, and saves selection", async () => {
    const app = await loadPluginApp(() => import("./app.tsx"));
    expect(app.settingsSections.map((s) => s.id)).toEqual([
      "credentials",
      "models",
    ]);
    const modelsSection = app.settingsSections.find((s) => s.id === "models")!;
    expect(modelsSection.title).toBe("Models");

    let stored = {
      textModel: "anthropic/claude-haiku-5.5",
      transcriptionModel: "openai/gpt-transcribe",
      reasoningEffort: "none" as const,
    };

    const listModelsSpy = vi.fn(async (input: unknown) => {
      const { task } = input as { task: string };
      if (task === "text") {
        return {
          models: [
            {
              id: "anthropic/claude-haiku-5.5",
              name: "Claude Haiku 5.5",
              owner: "anthropic",
            },
            {
              id: "mistral/mistral-small-3.2",
              name: "Mistral Small 3.2",
              owner: "mistral",
            },
          ],
        };
      }
      return {
        models: [
          {
            id: "openai/gpt-transcribe",
            name: "GPT Transcribe",
            owner: "openai",
          },
          {
            id: "mistral/voxtral-mini-transcribe-3",
            name: "Voxtral Mini Transcribe 3",
            owner: "mistral",
          },
        ],
      };
    });

    const slot = renderSlot(
      modelsSection,
      {},
      {
        pluginId: "ai-gateway",
        rpc: {
          getConfig: () => stored,
          setConfig: (input: unknown) => {
            stored = { ...stored, ...(input as Partial<typeof stored>) };
            return stored;
          },
          listModels: listModelsSpy,
        },
      },
    );

    try {
      await slot.findByText("Text completions");
      expect(slot.getByText("Voice input")).toBeTruthy();
      expect(slot.getByText("Reasoning effort")).toBeTruthy();
      expect(
        slot.getByRole("combobox", { name: "Text completions model" })
          .textContent,
      ).toContain("Claude Haiku 5.5");
      expect(
        slot.getByRole("combobox", { name: "Voice input model" }).textContent,
      ).toContain("GPT Transcribe");

      // Open the Text completions picker and select Other…
      fireEvent.click(
        slot.getByRole("combobox", { name: "Text completions model" }),
      );
      const otherOption = await slot.findByRole("option", { name: "Other…" });
      fireEvent.click(otherOption);

      // Dialog loads compatible models and filters by search query
      await slot.findByText("Choose text model");
      const listbox = slot.getByRole("listbox", { name: "Choose text model" });
      const search = slot.getByRole("textbox", { name: "Search models" });
      await within(listbox).findByText("Mistral Small 3.2");
      fireEvent.change(search, { target: { value: "mistral" } });
      expect(within(listbox).queryByText("Claude Haiku 5.5")).toBeNull();

      fireEvent.click(
        within(listbox).getByRole("option", { name: /Mistral Small 3\.2/ }),
      );

      await waitFor(() => {
        expect(stored.textModel).toBe("mistral/mistral-small-3.2");
      });
      expect(
        slot.getByRole("combobox", { name: "Text completions model" })
          .textContent,
      ).toContain("Mistral Small 3.2");
      expect(listModelsSpy).toHaveBeenCalledWith({
        task: "text",
      });

      // Pick a curated voice model directly without opening the dialog
      fireEvent.click(
        slot.getByRole("combobox", { name: "Voice input model" }),
      );
      fireEvent.click(
        await slot.findByRole("option", { name: "Scribe v2" }),
      );
      await waitFor(() => {
        expect(stored.transcriptionModel).toBe("elevenlabs/scribe-v2");
      });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows ordered API key discovery sources, failure details, and re-check action", async () => {
    const app = await loadPluginApp(() => import("./app.tsx"));
    const credentialsSection = app.settingsSections.find(
      (s) => s.id === "credentials",
    )!;
    expect(credentialsSection.title).toBe("API key discovery");

    let callCount = 0;
    const inspectSpy = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return {
          ready: false,
          activeSourceId: null,
          checks: [
            {
              id: "plugin-override",
              label: "API key override",
              location: "Plugin settings",
              state: "missing",
              found: false,
              active: false,
              summary: "Not set",
              detail: null,
            },
            {
              id: "host-pi-auth",
              label: "Pi auth file",
              location: "~/.pi/agent/auth.json",
              state: "error",
              found: false,
              active: false,
              summary: "Invalid JSON",
              detail: "~/.pi/agent/auth.json is not valid JSON.",
            },
          ],
        };
      }
      return {
        ready: true,
        activeSourceId: "host-pi-auth",
        checks: [
          {
            id: "plugin-override",
            label: "API key override",
            location: "Plugin settings",
            state: "missing",
            found: false,
            active: false,
            summary: "Not set",
            detail: null,
          },
          {
            id: "host-pi-auth",
            label: "Pi auth file",
            location: "~/.pi/agent/auth.json",
            state: "found",
            found: true,
            active: true,
            summary: "Found",
            detail: null,
          },
        ],
      };
    });

    const slot = renderSlot(
      credentialsSection,
      {},
      {
        pluginId: "ai-gateway",
        rpc: {
          inspectCredentials: inspectSpy,
        },
      },
    );

    try {
      await slot.findByText("~/.pi/agent/auth.json is not valid JSON.");
      expect(slot.getByText("Invalid JSON")).toBeTruthy();
      expect(slot.getByText(/No API key found\./)).toBeTruthy();

      fireEvent.click(slot.getByRole("button", { name: "Re-check sources" }));
      await slot.findByText("In use");
      expect(slot.queryByText(/No API key found\./)).toBeNull();
      expect(inspectSpy).toHaveBeenCalledTimes(2);
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
