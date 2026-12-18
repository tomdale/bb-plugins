import { useCallback, useRef, useState } from "react";
import { experimental_useRpcQuery, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./ring-actions";
import {
  DEFAULT_TRIGGER_CONFIG,
  TRIGGER_CONFIG_CHANNEL,
  sanitizeTriggerConfig,
  type TriggerConfig,
  type TriggerConfigPatch,
} from "./trigger-config";

const NO_INPUT = {};

export type TriggerConfigState = {
  /** Effective trigger configuration; defaults until the stored record loads. */
  config: TriggerConfig;
  /** True once the server copy has loaded, so writes never race unloaded state. */
  loaded: boolean;
  /** Merges updates into the saved configuration, or resets to defaults with null. */
  save(patch: TriggerConfigPatch | null): Promise<void>;
};

/**
 * Trigger configuration stored on the server, kept in sync across all open
 * windows via realtime signals.
 */
export function useTriggerConfig(): TriggerConfigState {
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: "triggerConfig",
    input: NO_INPUT,
  });
  const rpc = useRpc<typeof rpcContract>();
  const { refetch } = query;
  useRealtime(TRIGGER_CONFIG_CHANNEL, () => {
    void refetch();
  });

  const [pending, setPending] = useState<TriggerConfig | null>(null);
  const currentConfig = pending ?? (query.data ? sanitizeTriggerConfig(query.data.config) : DEFAULT_TRIGGER_CONFIG);
  const currentRef = useRef(currentConfig);
  currentRef.current = currentConfig;

  const save = useCallback(
    async (patch: TriggerConfigPatch | null) => {
      const optimistic =
        patch === null
          ? DEFAULT_TRIGGER_CONFIG
          : sanitizeTriggerConfig({ ...currentRef.current, ...patch });
      setPending(optimistic);
      try {
        await rpc.call("setTriggerConfig", { config: patch });
        await refetch();
      } finally {
        setPending((current) => (current === optimistic ? null : current));
      }
    },
    [refetch, rpc],
  );

  return {
    config: currentConfig,
    loaded: query.data !== undefined,
    save,
  };
}
