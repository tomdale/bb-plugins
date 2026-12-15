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

  it("collapses API key source by default when ready and expands on click", async () => {
    const app = await loadPluginApp(() => import("./app.tsx"));
    const credentialsSection = app.settingsSections.find(
      (s) => s.id === "credentials",
    )!;
    expect(credentialsSection.title).toBeUndefined();

    const inspectSpy = vi.fn(() => ({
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
    }));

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
      const toggle = await slot.findByRole("button", { name: "Pi auth file" });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(slot.queryByText("~/.pi/agent/auth.json")).toBeNull();
      expect(slot.queryByRole("button", { name: "Re-check sources" })).toBeNull();

      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(slot.getByText("~/.pi/agent/auth.json")).toBeTruthy();
      expect(slot.getByText("In use")).toBeTruthy();
      expect(
        slot.getByRole("button", { name: "Re-check sources" }),
      ).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("auto-expands API key source when no key is found and supports re-check", async () => {
    const app = await loadPluginApp(() => import("./app.tsx"));
    const credentialsSection = app.settingsSections.find(
      (s) => s.id === "credentials",
    )!;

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
      expect(
        slot.getByText(
          "Add an override above or configure one of these sources.",
        ),
      ).toBeTruthy();

      fireEvent.click(slot.getByRole("button", { name: "Re-check sources" }));
      await slot.findByRole("button", { name: "Pi auth file" });
      expect(inspectSpy).toHaveBeenCalledTimes(2);
    } finally {
      slot.lifecycle.unmount();
    }
  });
});
