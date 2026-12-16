import { Popover } from "@base-ui/react/popover";
import type { ManagedOptions } from "@agentkib/web-client";
import { Check, ChevronDown, TriangleAlert } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import {
  composerEffortText,
  composerModelCopy,
  modelAvailabilityHintText,
  modelAvailabilityReasonText,
  type ComposerModelLocale,
} from "./composer-model-copy";
import {
  isModelAvailabilityBlocked,
  modelEffortAvailability,
  projectDefaultModelPreferenceOptions,
  selectableModelEffortsForTier,
  type DefaultEffortPreferenceChoice,
  type DefaultModelPreferenceChoice,
} from "./model-availability";

export type DefaultModelPreferenceValue = {
  modelId: string | null;
  effort: string | null;
};

export interface AgentDefaultModelControlProps {
  locale: ComposerModelLocale;
  agentLabel: string;
  icon?: ReactNode;
  options?: ManagedOptions;
  value: DefaultModelPreferenceValue;
  readOnly?: boolean;
  disabled?: boolean;
  onChange?: (next: DefaultModelPreferenceValue) => void;
}

/**
 * Settings Page 1 Card 2 ("Default model & reasoning effort for new sessions") integration row.
 * Consumes the frozen `ManagedOptions` availability contract with solid-surface BaseUI popovers,
 * keyboard-focusable disabled reasons, U140 effort visibility, and U35/U140 read-only narrowing.
 */
export function AgentDefaultModelControl({
  locale,
  agentLabel,
  icon,
  options,
  value,
  readOnly = false,
  disabled = false,
  onChange,
}: AgentDefaultModelControlProps) {
  const copy = composerModelCopy[locale];
  const baseId = useId();
  const [modelOpen, setModelOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);

  const projected = projectDefaultModelPreferenceOptions(options, value);
  const selectedModelChoice = projected.models.find((item) => item.selected);
  const displayModelLabel = projected.selectedModelMissing
    ? (value.modelId ?? copy.agentDefaultOption)
    : selectedModelChoice?.isAgentDefault || !selectedModelChoice
      ? copy.agentDefaultOption
      : (selectedModelChoice.label ?? selectedModelChoice.id);
  const displayEffortLabel = value.effort
    ? composerEffortText(locale, value.effort)
    : copy.defaultEffort;

  const selectionReason = projected.selectionBlocked
    ? modelAvailabilityReasonText(
        locale,
        projected.selectionAvailability?.available === false
          ? projected.selectionAvailability.reason
          : undefined,
      )
    : undefined;
  const selectionOnUse =
    !projected.selectionBlocked &&
    projected.selectionAvailability?.available === true &&
    projected.selectionAvailability.verification === "on-use";

  const selectedOption = value.modelId
    ? options?.models?.find(
        (item) => item.id === value.modelId || item.resolvedModel === value.modelId,
      )
    : undefined;
  const defaultEffortAvail = selectedOption
    ? modelEffortAvailability(selectedOption, null, undefined)
    : undefined;
  const defaultEffortBlocked = isModelAvailabilityBlocked(defaultEffortAvail);

  const interactive = !readOnly && !disabled && !!onChange && !!options?.available;

  function chooseModel(choice: DefaultModelPreferenceChoice) {
    if (!interactive || choice.blocked) return;
    if (choice.isAgentDefault) {
      onChange({ modelId: null, effort: null });
      setModelOpen(false);
      return;
    }
    const targetOption = options?.models?.find((item) => item.id === choice.id);
    const selectableEfforts = selectableModelEffortsForTier(targetOption, undefined);
    const nextEffort =
      value.effort && selectableEfforts.includes(value.effort)
        ? value.effort
        : targetOption?.defaultEffort && selectableEfforts.includes(targetOption.defaultEffort)
          ? targetOption.defaultEffort
          : !isModelAvailabilityBlocked(modelEffortAvailability(targetOption, null, undefined))
            ? null
            : (selectableEfforts[0] ?? null);
    onChange({ modelId: choice.id, effort: nextEffort });
    setModelOpen(false);
  }

  function chooseEffort(choice: DefaultEffortPreferenceChoice | null) {
    if (!interactive) return;
    if (choice === null && defaultEffortBlocked) return;
    if (choice && choice.blocked) return;
    onChange({ modelId: value.modelId, effort: choice ? choice.id : null });
    setEffortOpen(false);
  }

  return (
    <div
      className="flex min-h-14 flex-col gap-2 px-5 py-3"
      data-slot="agent-default-model-row"
      data-model-availability={
        projected.selectionBlocked ? "unavailable" : selectionOnUse ? "on-use" : undefined
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {icon}
          <span className="truncate text-sm font-medium text-foreground">{agentLabel}</span>
        </div>

        {readOnly ? (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <span>{displayModelLabel}</span>
            {projected.showsEffort && (
              <>
                <span aria-hidden="true">·</span>
                <span>{displayEffortLabel}</span>
              </>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Popover.Root open={modelOpen && interactive} onOpenChange={setModelOpen}>
              <Popover.Trigger
                disabled={!interactive}
                aria-label={`${agentLabel} · ${copy.defaultModelLabel}: ${displayModelLabel}`}
                className="inline-flex h-9 min-w-44 max-w-64 items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 text-sm text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              >
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  {projected.selectionBlocked && (
                    <TriangleAlert
                      className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                      aria-hidden="true"
                    />
                  )}
                  <span className="truncate">{displayModelLabel}</span>
                </span>
                <ChevronDown
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-[100]">
                  <Popover.Popup
                    aria-label={`${agentLabel} · ${copy.defaultModelLabel}`}
                    className="w-72 max-w-[calc(100vw-24px)] rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg outline-none"
                  >
                    <div
                      role="group"
                      aria-label={copy.defaultModelLabel}
                      className="max-h-72 overflow-y-auto"
                    >
                      {projected.models.map((choice, index) => {
                        const label = choice.isAgentDefault
                          ? copy.agentDefaultOption
                          : (choice.label ?? choice.id);
                        const hint = modelAvailabilityHintText(locale, choice.availability);
                        const hintId = hint ? `${baseId}-model-hint-${index}` : undefined;
                        return (
                          <button
                            key={choice.isAgentDefault ? "__agent_default__" : choice.id}
                            type="button"
                            aria-pressed={choice.selected}
                            aria-disabled={choice.blocked || undefined}
                            aria-describedby={hintId}
                            data-model-availability={
                              choice.blocked
                                ? "unavailable"
                                : choice.availability?.available === true &&
                                    choice.availability.verification === "on-use"
                                  ? "on-use"
                                  : undefined
                            }
                            className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                              choice.blocked
                                ? "cursor-not-allowed text-muted-foreground opacity-60"
                                : "hover:bg-muted text-foreground"
                            }`}
                            onClick={(event) => {
                              if (choice.blocked) {
                                event.preventDefault();
                                return;
                              }
                              chooseModel(choice);
                            }}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block truncate">{label}</span>
                              {hint && (
                                <span
                                  id={hintId}
                                  className="block text-xs leading-4 text-muted-foreground"
                                >
                                  {hint}
                                </span>
                              )}
                            </span>
                            {choice.selected && (
                              <Check
                                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>

            {projected.showsEffort && (
              <Popover.Root open={effortOpen && interactive} onOpenChange={setEffortOpen}>
                <Popover.Trigger
                  disabled={!interactive}
                  aria-label={`${agentLabel} · ${copy.defaultEffortLabel}: ${displayEffortLabel}`}
                  className="inline-flex h-9 min-w-28 items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 text-sm text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  <span className="truncate">{displayEffortLabel}</span>
                  <ChevronDown
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-[100]">
                    <Popover.Popup
                      aria-label={`${agentLabel} · ${copy.defaultEffortLabel}`}
                      className="w-56 max-w-[calc(100vw-24px)] rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg outline-none"
                    >
                      <div role="group" aria-label={copy.defaultEffortLabel}>
                        <button
                          type="button"
                          aria-pressed={!value.effort}
                          aria-disabled={defaultEffortBlocked || undefined}
                          aria-describedby={
                            defaultEffortBlocked ? `${baseId}-default-effort-hint` : undefined
                          }
                          className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            defaultEffortBlocked
                              ? "cursor-not-allowed text-muted-foreground opacity-60"
                              : "text-foreground hover:bg-muted"
                          }`}
                          onClick={(event) => {
                            if (defaultEffortBlocked) {
                              event.preventDefault();
                              return;
                            }
                            chooseEffort(null);
                          }}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{copy.defaultEffort}</span>
                            {defaultEffortBlocked && (
                              <span
                                id={`${baseId}-default-effort-hint`}
                                className="block text-xs leading-4 text-muted-foreground"
                              >
                                {modelAvailabilityHintText(locale, defaultEffortAvail)}
                              </span>
                            )}
                          </span>
                          {!value.effort && (
                            <Check
                              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                        {projected.efforts.map((choice, index) => {
                          const hint = modelAvailabilityHintText(locale, choice.availability);
                          const hintId = hint ? `${baseId}-effort-hint-${index}` : undefined;
                          return (
                            <button
                              key={choice.id}
                              type="button"
                              aria-pressed={choice.selected}
                              aria-disabled={choice.blocked || undefined}
                              aria-describedby={hintId}
                              className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                                choice.blocked
                                  ? "cursor-not-allowed text-muted-foreground opacity-60"
                                  : "hover:bg-muted text-foreground"
                              }`}
                              onClick={(event) => {
                                if (choice.blocked) {
                                  event.preventDefault();
                                  return;
                                }
                                chooseEffort(choice);
                              }}
                            >
                              <span className="min-w-0 flex-1">
                                <span className="block truncate">
                                  {composerEffortText(locale, choice.id)}
                                </span>
                                {hint && (
                                  <span
                                    id={hintId}
                                    className="block text-xs leading-4 text-muted-foreground"
                                  >
                                    {hint}
                                  </span>
                                )}
                              </span>
                              {choice.selected && (
                                <Check
                                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>
            )}
          </div>
        )}
      </div>

      {selectionReason && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-700 dark:text-amber-300"
        >
          <span>{selectionReason}</span>
          {interactive && projected.safeAlternative && (
            <button
              type="button"
              className="rounded-md border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() =>
                onChange({
                  modelId: projected.safeAlternative!.modelId,
                  effort: projected.safeAlternative!.effort ?? null,
                })
              }
            >
              {copy.switchToModel.replace(
                "{model}",
                projected.safeAlternative.modelId === null
                  ? copy.agentDefaultOption
                  : (projected.safeAlternative.label ?? projected.safeAlternative.modelId),
              )}
            </button>
          )}
        </div>
      )}
      {selectionOnUse && (
        <p className="text-xs text-muted-foreground">{copy.availabilityCheckedOnUse}</p>
      )}
    </div>
  );
}
