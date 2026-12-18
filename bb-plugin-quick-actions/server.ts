import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  RING_ACTIONS_CHANNEL,
  rpcContract,
  sanitizeRingActions,
  type RingAction,
} from "./ring-actions";
import {
  TRIGGER_CONFIG_CHANNEL,
  sanitizeTriggerConfig,
  type TriggerConfig,
} from "./trigger-config";

const RING_ACTIONS_KEY = "ring-actions";
const TRIGGER_CONFIG_KEY = "trigger-config";

export default async function plugin(bb: BbPluginApi) {
  const readRingActions = async () =>
    sanitizeRingActions(await bb.storage.kv.get<RingAction[]>(RING_ACTIONS_KEY));

  const readTriggerConfig = async (): Promise<TriggerConfig> =>
    sanitizeTriggerConfig(await bb.storage.kv.get<unknown>(TRIGGER_CONFIG_KEY));

  bb.rpc.register(rpcContract, {
    ringActions: async () => ({ actions: await readRingActions() }),
    setRingActions: async ({ actions }) => {
      if (actions === null) await bb.storage.kv.delete(RING_ACTIONS_KEY);
      else await bb.storage.kv.set(RING_ACTIONS_KEY, actions);
      const saved = await readRingActions();
      // Every open window refetches, so each ring and settings view agrees.
      bb.realtime.publish(RING_ACTIONS_CHANNEL, null);
      return { actions: saved };
    },
    triggerConfig: async () => ({ config: await readTriggerConfig() }),
    setTriggerConfig: async ({ config }) => {
      if (config === null) {
        await bb.storage.kv.delete(TRIGGER_CONFIG_KEY);
      } else {
        const current = await readTriggerConfig();
        const merged = sanitizeTriggerConfig({ ...current, ...config });
        await bb.storage.kv.set(TRIGGER_CONFIG_KEY, merged);
      }
      const saved = await readTriggerConfig();
      bb.realtime.publish(TRIGGER_CONFIG_CHANNEL, null);
      return { config: saved };
    },
  });
}
