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
    expect(app.settingsSections).toHaveLength(1);
    expect(app.settingsSections[0]!.title).toBe("Models");

    let stored = {
      textModel: "google/gemini-2.5-flash-lite",
      transcriptionModel: "openai/gpt-4o-mini-transcribe",
      reasoningEffort: "default" as const,
    };

    const listModelsSpy = vi.fn(async (input: unknown) => {
      const { task } = input as { task: string };
      if (task === "text") {
        return {
          models: [
            {
              id: "google/gemini-2.5-flash-lite",
              name: "Gemini 2.5 Flash Lite",
              owner: "google",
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
            id: "openai/gpt-4o-mini-transcribe",
            name: "GPT-4o mini Transcribe",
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
      app.settingsSections[0]!,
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
      ).toContain("Gemini 2.5 Flash Lite");
      expect(
        slot.getByRole("combobox", { name: "Voice input model" }).textContent,
      ).toContain("GPT-4o mini Transcribe");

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
      expect(within(listbox).queryByText("Gemini 2.5 Flash Lite")).toBeNull();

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
});
