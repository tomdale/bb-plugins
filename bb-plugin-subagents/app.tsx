import { definePluginApp, experimental_THREAD_INFO_SECTION_GROUPS } from "@get-bb/plugin-sdk/app";
import { SubagentsPanel } from "./src/panel.tsx";
import { rowStatusScript } from "./src/row-status.ts";
import {
  SubagentsBannerAction,
  SubagentsBannerDetails,
  SubagentsBannerSummary,
  SubagentsCardSection,
  useSubagentsBannerVisible,
} from "./src/thread-context.tsx";

export default definePluginApp(app => {
  // An action tab: it joins the thread panel's action list and opens a
  // closable instance per thread, so the run list stays beside the thread.
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "subagents",
    title: "Subagents",
    icon: "Bot",
    layout: "flush",
    component: SubagentsPanel,
  });
  app.slots.experimental_threadContextItem?.({
    id: "subagents",
    title: "Subagents",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: 30,
    card: { section: SubagentsCardSection },
    banner: {
      useVisible: useSubagentsBannerVisible,
      summary: SubagentsBannerSummary,
      action: SubagentsBannerAction,
      details: SubagentsBannerDetails,
    },
  });
  app.contentScripts.register(rowStatusScript);
});
