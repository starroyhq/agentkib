import { useEffect, type ReactNode } from "react";
import type {
  ModelAvailability,
  SessionSettings,
  SessionSettingValues,
} from "@agentkib/web-client";
import type { ComposerModelChange } from "./composer-model-picker";
import { isComposerModelDraft } from "./composer-model-draft";
import {
  composerModelCopy,
  modelAvailabilityReasonText,
  type ComposerModelLocale,
} from "./composer-model-copy";
import {
  canApplyModelChange,
  findSafeModelAlternative,
  isModelAvailabilityBlocked,
  modelSelectionAvailability,
  type SafeModelAlternative,
} from "./model-availability";
import { useSessionPlatform } from "./session-platform";

export function dispatchComposerModelChange({
  fields,
  writeLocked,
  settings,
  selection,
  nativeVariants,
  stageDraft,
  mutateSettings,
}: {
  fields: ComposerModelChange;
  writeLocked: boolean;
  settings?: SessionSettings;
  selection?: SessionSettingValues;
  nativeVariants: boolean;
  stageDraft: (fields: ComposerModelChange) => void;
  mutateSettings: (fields: ComposerModelChange) => Promise<boolean>;
}): Promise<boolean> {
  if (writeLocked || !canApplyModelChange(settings, selection, fields, { nativeVariants }))
    return Promise.resolve(false);
  if (!isComposerModelDraft(fields)) return mutateSettings(fields);
  stageDraft(fields);
  return Promise.resolve(true);
}

export type NextTurnModelNoticeState = {
  blocked: boolean;
  reason?: string;
  safeAlternative?: SafeModelAlternative;
};

/** Derive next-turn model unavailability for an existing session, honoring staged draft changes. */
export function resolveNextTurnModelState({
  settings,
  selection,
  hasDraft,
  writeLocked,
  turnActive,
  fastTierIds,
  locale,
}: {
  settings?: SessionSettings;
  selection?: SessionSettingValues;
  hasDraft: boolean;
  writeLocked: boolean;
  turnActive: boolean;
  fastTierIds?: readonly string[];
  locale: ComposerModelLocale;
}): NextTurnModelNoticeState {
  if (!settings?.available) return { blocked: false };
  const draftModel = hasDraft
    ? settings.options.models.find(
        (item) => item.id === selection?.modelId || item.resolvedModel === selection?.modelId,
      )
    : undefined;
  const availability: ModelAvailability | undefined = hasDraft
    ? draftModel
      ? modelSelectionAvailability(draftModel, {
          effort: selection?.effort,
          serviceTierId: selection?.serviceTierId,
        })
      : settings.nextTurnModelAvailability
    : settings.nextTurnModelAvailability;
  const blocked = isModelAvailabilityBlocked(availability);
  if (!blocked) return { blocked: false };
  return {
    blocked: true,
    reason: modelAvailabilityReasonText(
      locale,
      availability?.available === false ? availability.reason : undefined,
    ),
    safeAlternative:
      !writeLocked && !turnActive
        ? findSafeModelAlternative(settings, selection, fastTierIds)
        : undefined,
  };
}

export function useNextTurnModelAvailability(
  params: Parameters<typeof resolveNextTurnModelState>[0] & {
    onBlocked?: (blocked: boolean) => void;
  },
): NextTurnModelNoticeState {
  const { onBlocked, ...rest } = params;
  const state = resolveNextTurnModelState(rest);
  useEffect(() => {
    onBlocked?.(state.blocked);
  }, [onBlocked, state.blocked]);
  useEffect(() => () => onBlocked?.(false), [onBlocked]);
  return state;
}

export function NextTurnModelAvailabilityBanner({
  locale,
  state,
  canEdit,
  disabled,
  canOpenModels,
  onApplyAlternative,
  onOpenModels,
}: {
  locale: ComposerModelLocale;
  state: NextTurnModelNoticeState;
  canEdit: boolean;
  disabled: boolean;
  canOpenModels: boolean;
  onApplyAlternative: (change: ComposerModelChange) => void;
  onOpenModels: () => void;
}) {
  if (!state.blocked || !state.reason) return null;
  const copy = composerModelCopy[locale];
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-background px-3 py-2 text-xs text-foreground shadow-sm"
    >
      <span className="text-amber-800 dark:text-amber-200">
        {copy.nextTurnUnavailable} · {state.reason}
      </span>
      {canEdit && (state.safeAlternative || canOpenModels) && (
        <button
          type="button"
          className="inline-flex h-7 shrink-0 items-center justify-center rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          disabled={disabled}
          onClick={() => {
            if (state.safeAlternative) onApplyAlternative(state.safeAlternative.change);
            else onOpenModels();
          }}
        >
          {state.safeAlternative
            ? copy.switchToModel.replace(
                "{model}",
                state.safeAlternative.model.name ?? state.safeAlternative.modelId,
              )
            : copy.chooseAvailableModel}
        </button>
      )}
    </div>
  );
}

export function ComposerModelNotices({
  locale,
  settings,
  selection,
  hasDraft,
  writeLocked,
  turnActive,
  fastTierIds,
  onBlocked,
  disabled,
  onApplyAlternative,
  onOpenModels,
  notice,
  noticeReason,
  preparesSettings,
  rejectsModel,
  reasonText,
  refusedActionLabel,
  refusedDisabled,
  onOpenRefused,
}: {
  locale: ComposerModelLocale;
  settings?: SessionSettings;
  selection?: SessionSettingValues;
  hasDraft: boolean;
  writeLocked: boolean;
  turnActive: boolean;
  fastTierIds?: readonly string[];
  onBlocked?: (blocked: boolean) => void;
  disabled: boolean;
  onApplyAlternative: (change: ComposerModelChange) => void;
  onOpenModels: () => void;
  notice?: string;
  noticeReason?: string;
  preparesSettings: boolean;
  rejectsModel?: (reason?: string) => boolean;
  reasonText: (reason?: string) => ReactNode;
  refusedActionLabel: string;
  refusedDisabled: boolean;
  onOpenRefused: (page: "effort" | "models") => void;
}) {
  const {
    components: { Button },
  } = useSessionPlatform();
  const nextTurnState = useNextTurnModelAvailability({
    settings,
    selection,
    hasDraft,
    writeLocked,
    turnActive,
    fastTierIds,
    locale,
    onBlocked,
  });
  const refused =
    notice === "notDispatched" &&
    (preparesSettings
      ? rejectsModel?.(noticeReason) === true
      : noticeReason === "unsupported-model" || noticeReason === "unsupported-effort");
  return (
    <>
      {!turnActive && (
        <NextTurnModelAvailabilityBanner
          locale={locale}
          state={nextTurnState}
          canEdit={!writeLocked}
          disabled={disabled}
          canOpenModels={settings?.writable.model?.available === true}
          onApplyAlternative={onApplyAlternative}
          onOpenModels={onOpenModels}
        />
      )}
      {refused && (
        <div role="status" className="space-y-1 px-1 text-xs leading-5 text-muted-foreground">
          <p>{reasonText(noticeReason)}</p>
          <Button
            type="button"
            variant="link"
            className="h-auto min-h-11 whitespace-normal px-0 text-xs"
            disabled={refusedDisabled}
            onClick={() => onOpenRefused(noticeReason?.includes("effort") ? "effort" : "models")}
          >
            {refusedActionLabel}
          </Button>
        </div>
      )}
    </>
  );
}

export function ComposerSettingsWriteAlert({
  status,
  showAction,
  disabled,
  actionLabel,
  onAction,
}: {
  status?: string;
  showAction: boolean;
  disabled: boolean;
  actionLabel: string;
  onAction: () => void;
}) {
  const {
    components: { Button },
  } = useSessionPlatform();
  if (!status) return null;
  return (
    <div
      role="alert"
      className="absolute inset-x-0 bottom-full z-20 mb-2 flex items-center justify-between gap-2 rounded-lg border bg-background px-3 py-2 text-xs text-destructive-text shadow-sm"
    >
      <span>{status}</span>
      {showAction && (
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onAction}>
          {actionLabel}
        </Button>
      )}
    </div>
  );
}
