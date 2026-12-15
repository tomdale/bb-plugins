import { useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_showErrorToast,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SETTINGS_INLINE_SELECT_CLASS,
  SettingsList,
  SettingsListAction,
  SettingsListItem,
  SettingsListMessage,
} from "@/components/ui/settings-section";
import { rpcContract, type CredentialCheck } from "./contract.js";
import {
  displayModelLabel,
  filterModelsByQuery,
  REASONING_EFFORT_LABELS,
  reasoningEffortSchema,
  reasoningEffortValues,
  recommendedModelsForTask,
  type ModelCatalogItem,
  type ModelTask,
  type ReasoningEffort,
} from "./models.js";

const OTHER_MODEL_VALUE = "__other__";

function ModelTaskSelect({
  ariaLabel,
  task,
  value,
  knownNames,
  disabled,
  onSelectModel,
  onOpenOther,
}: {
  ariaLabel: string;
  task: ModelTask;
  value: string;
  knownNames: Readonly<Record<string, string>>;
  disabled: boolean;
  onSelectModel: (modelId: string) => void;
  onOpenOther: () => void;
}) {
  const recommended = recommendedModelsForTask(task);
  const isRecommended = recommended.some((item) => item.id === value);
  const customLabel = displayModelLabel(value, recommended, knownNames);

  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(nextValue) => {
        if (nextValue === OTHER_MODEL_VALUE) {
          onOpenOther();
          return;
        }
        onSelectModel(nextValue);
      }}
    >
      <SelectTrigger
        aria-label={ariaLabel}
        className={`${SETTINGS_INLINE_SELECT_CLASS} max-w-[16rem]`}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {!isRecommended ? (
          <>
            <SelectItem value={value}>{customLabel}</SelectItem>
            <SelectSeparator />
          </>
        ) : null}
        {recommended.map((item) => (
          <SelectItem key={item.id} value={item.id}>
            {item.name}
          </SelectItem>
        ))}
        <SelectSeparator />
        <SelectItem value={OTHER_MODEL_VALUE}>Other…</SelectItem>
      </SelectContent>
    </Select>
  );
}

function ModelPickerDialog({
  open,
  task,
  currentModelId,
  disabled,
  onOpenChange,
  onPick,
}: {
  open: boolean;
  task: ModelTask;
  currentModelId: string;
  disabled: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (model: ModelCatalogItem) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const [query, setQuery] = useState("");
  const [modelsByTask, setModelsByTask] = useState<
    Partial<Record<ModelTask, ModelCatalogItem[]>>
  >({});
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const loadedOnceRef = useRef<Partial<Record<ModelTask, boolean>>>({});

  const models = modelsByTask[task];

  useEffect(() => {
    if (!open) return;
    setQuery("");
  }, [open, task]);

  useEffect(() => {
    if (!open) return;
    const isRefresh = reloadNonce > 0;
    if (!isRefresh && loadedOnceRef.current[task]) return;
    let cancelled = false;
    setLoading(true);
    setErrorMessage(null);
    rpcRef.current
      .call("listModels", isRefresh ? { task, refresh: true } : { task })
      .then((result) => {
        if (cancelled) return;
        loadedOnceRef.current[task] = true;
        setModelsByTask((prev) => ({ ...prev, [task]: result.models }));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "Could not load compatible models.";
        setErrorMessage(message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, task, reloadNonce]);

  const filtered = useMemo(
    () => (models ? filterModelsByQuery(models, query) : []),
    [models, query],
  );

  const title =
    task === "text" ? "Choose text model" : "Choose transcription model";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models"
            aria-label="Search models"
            autoFocus
          />
          <div
            role="listbox"
            aria-label={title}
            className="max-h-72 space-y-0.5 overflow-y-auto -mx-1 px-1"
          >
            {loading && models === undefined ? (
              <p
                role="status"
                className="px-2 py-6 text-center text-sm text-muted-foreground"
              >
                Loading compatible models…
              </p>
            ) : errorMessage !== null && models === undefined ? (
              <div className="space-y-2 px-2 py-4 text-center">
                <p role="alert" className="text-sm text-destructive-text">
                  {errorMessage}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setReloadNonce((count) => count + 1)}
                >
                  Retry
                </Button>
              </div>
            ) : filtered.length === 0 ? (
              <p className="px-2 py-6 text-center text-sm text-muted-foreground">
                No matching models.
              </p>
            ) : (
              filtered.map((model) => {
                const selected = model.id === currentModelId;
                return (
                  <button
                    key={model.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={disabled}
                    onClick={() => {
                      onPick(model);
                      onOpenChange(false);
                    }}
                    className="flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-foreground">
                        {model.name}
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        {model.id}
                      </div>
                    </div>
                    {selected ? (
                      <Icon
                        name="Check"
                        className="size-4 shrink-0 text-foreground"
                        aria-hidden
                      />
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ModelsSettings() {
  const configQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: "getConfig",
    input: {},
  });
  const setConfigMutation = experimental_useRpcMutation({
    contract: rpcContract,
    method: "setConfig",
    optimistic: (patch, cache) => {
      cache.update("getConfig", {}, (current) => ({
        textModel: patch.textModel ?? current.textModel,
        transcriptionModel:
          patch.transcriptionModel ?? current.transcriptionModel,
        reasoningEffort: patch.reasoningEffort ?? current.reasoningEffort,
      }));
    },
  });

  // Keep the open flag separate from the active task so dialog contents stay
  // stable while the close transition runs.
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerTask, setPickerTask] = useState<ModelTask>("text");
  const [knownNames, setKnownNames] = useState<Record<string, string>>({});

  const config = configQuery.data;
  const saveDisabled =
    configQuery.isLoading ||
    config === undefined ||
    setConfigMutation.isPending;

  const updateConfig = (patch: {
    textModel?: string;
    transcriptionModel?: string;
    reasoningEffort?: ReasoningEffort;
  }) => {
    if (config === undefined) return;
    void setConfigMutation.mutate(patch).catch((error: unknown) => {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Could not save Vercel AI Gateway model settings",
      });
    });
  };

  if (config === undefined) {
    return (
      <SettingsList>
        {configQuery.error ? (
          <SettingsListMessage tone="error">
            Could not load Vercel AI Gateway model settings.
          </SettingsListMessage>
        ) : (
          <SettingsListMessage>Loading models…</SettingsListMessage>
        )}
      </SettingsList>
    );
  }

  return (
    <>
      <SettingsList>
        <SettingsListItem
          title="Text completions"
          control={
            <ModelTaskSelect
              ariaLabel="Text completions model"
              task="text"
              value={config.textModel}
              knownNames={knownNames}
              disabled={saveDisabled}
              onSelectModel={(textModel) => updateConfig({ textModel })}
              onOpenOther={() => {
                setPickerTask("text");
                setPickerOpen(true);
              }}
            />
          }
        >
          <SettingsListItem
            title="Reasoning effort"
            control={
              <Select
                value={config.reasoningEffort}
                disabled={saveDisabled}
                onValueChange={(nextValue) => {
                  const parsed = reasoningEffortSchema.safeParse(nextValue);
                  if (parsed.success) {
                    updateConfig({ reasoningEffort: parsed.data });
                  }
                }}
              >
                <SelectTrigger
                  aria-label="Reasoning effort"
                  className={SETTINGS_INLINE_SELECT_CLASS}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {reasoningEffortValues.map((effort) => (
                    <SelectItem key={effort} value={effort}>
                      {REASONING_EFFORT_LABELS[effort]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
        </SettingsListItem>
        <SettingsListItem
          title="Voice input"
          control={
            <ModelTaskSelect
              ariaLabel="Voice input model"
              task="transcription"
              value={config.transcriptionModel}
              knownNames={knownNames}
              disabled={saveDisabled}
              onSelectModel={(transcriptionModel) =>
                updateConfig({ transcriptionModel })
              }
              onOpenOther={() => {
                setPickerTask("transcription");
                setPickerOpen(true);
              }}
            />
          }
        />
      </SettingsList>
      <ModelPickerDialog
        open={pickerOpen}
        task={pickerTask}
        currentModelId={
          pickerTask === "text" ? config.textModel : config.transcriptionModel
        }
        disabled={saveDisabled}
        onOpenChange={setPickerOpen}
        onPick={(model) => {
          setKnownNames((prev) => ({ ...prev, [model.id]: model.name }));
          if (pickerTask === "text") {
            updateConfig({ textModel: model.id });
          } else {
            updateConfig({ transcriptionModel: model.id });
          }
        }}
      />
    </>
  );
}

function CredentialStatusLabel({ check }: { check: CredentialCheck }) {
  if (check.active) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
        <Icon
          name="CircleCheck"
          className="size-3.5 text-foreground"
          aria-hidden
        />
        In use
      </span>
    );
  }
  if (check.found) {
    return <span className="text-xs text-muted-foreground">Available</span>;
  }
  if (check.state === "error") {
    return (
      <span className="text-xs text-destructive-text">{check.summary}</span>
    );
  }
  return (
    <span className="text-xs text-muted-foreground">{check.summary}</span>
  );
}

function nestedCheckDescription(check: CredentialCheck) {
  const showPath = check.id === "host-pi-auth";
  if (check.state !== "error" && check.detail !== null) {
    return showPath ? (
      <div>
        <div>{check.location}</div>
        <div>{check.detail}</div>
      </div>
    ) : (
      check.detail
    );
  }
  return showPath ? check.location : undefined;
}

export function CredentialsSettings() {
  const credentialsQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: "inspectCredentials",
    input: {},
  });
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);

  const inspection = credentialsQuery.data;

  if (inspection === undefined) {
    if (credentialsQuery.error) {
      return (
        <SettingsList dividers={false}>
          <SettingsListMessage tone="error">
            Could not inspect Vercel AI Gateway credential sources.
          </SettingsListMessage>
          <SettingsListAction
            icon="RotateCcw"
            disabled={credentialsQuery.isFetching}
            onClick={() => void credentialsQuery.refetch()}
          >
            {credentialsQuery.isFetching ? "Checking…" : "Retry"}
          </SettingsListAction>
        </SettingsList>
      );
    }
    return (
      <SettingsList dividers={false}>
        <SettingsListItem
          title="API key source"
          control={
            <span className="text-xs text-muted-foreground">
              Checking sources…
            </span>
          }
        />
      </SettingsList>
    );
  }

  const activeIndex = inspection.checks.findIndex((check) => check.active);
  const activeCheck =
    activeIndex >= 0 ? inspection.checks[activeIndex]! : null;
  const hasHigherPriorityError = inspection.checks
    .slice(0, activeIndex >= 0 ? activeIndex : inspection.checks.length)
    .some((check) => check.state === "error");
  const expanded =
    userExpanded ?? (!inspection.ready || hasHigherPriorityError);

  const summaryDescription = !inspection.ready
    ? "Add an override above or configure one of these sources."
    : hasHigherPriorityError
      ? "A higher-priority source failed; using fallback."
      : undefined;

  return (
    <SettingsList dividers={false}>
      <SettingsListItem
        title="API key source"
        description={summaryDescription}
        control={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            onClick={() => setUserExpanded(!expanded)}
            className="h-8 gap-1.5 px-2 font-normal text-foreground hover:bg-state-hover"
          >
            {activeCheck !== null ? (
              <>
                <Icon
                  name={hasHigherPriorityError ? "AlertTriangle" : "CircleCheck"}
                  className={
                    hasHigherPriorityError
                      ? "size-3.5 text-destructive-text"
                      : "size-3.5 text-foreground"
                  }
                  aria-hidden
                />
                <span>{activeCheck.label}</span>
              </>
            ) : (
              <span className="text-destructive-text">No key found</span>
            )}
            <Icon
              name={expanded ? "ChevronDown" : "ChevronRight"}
              className="size-3.5 text-muted-foreground"
              aria-hidden
            />
          </Button>
        }
      >
        {expanded ? (
          <>
            {inspection.checks.map((check) => (
              <SettingsListItem
                key={check.id}
                title={check.label}
                description={nestedCheckDescription(check)}
                error={
                  check.state === "error" && check.detail !== null
                    ? check.detail
                    : undefined
                }
                control={<CredentialStatusLabel check={check} />}
              />
            ))}
            <SettingsListAction
              icon="RotateCcw"
              disabled={credentialsQuery.isFetching}
              onClick={() => void credentialsQuery.refetch()}
            >
              {credentialsQuery.isFetching ? "Checking…" : "Re-check sources"}
            </SettingsListAction>
          </>
        ) : undefined}
      </SettingsListItem>
    </SettingsList>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "credentials",
    component: CredentialsSettings,
  });
  app.slots.settingsSection({
    id: "models",
    title: "Models",
    component: ModelsSettings,
  });
});
