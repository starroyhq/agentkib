import { ComposerLoadingPlaceholder } from "./composer-loading-placeholder";
import { isComposerModelDraft, nearestComposerEffort } from "./composer-model-draft";
import { hasManagedPreparedSettings } from "./agents/session-model-settings";
import {
  Fragment,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type Ref,
} from "react";
import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { Slider } from "@base-ui/react/slider";
import { Tooltip } from "@base-ui/react/tooltip";
import {
  Check,
  ChevronDown,
  ChevronRight,
  LoaderCircle,
  RotateCcw,
  SlidersHorizontal,
  Terminal,
  TriangleAlert,
} from "lucide-react";
import { ComposerFastIcon } from "./composer-fast-icon";
import {
  canApplyModelChange,
  defaultCatalogModelAvailability,
  findSafeModelAlternative,
  isModelAvailabilityBlocked,
  modelEffortAvailability,
  modelOptionAvailability,
  modelSelectionAvailability,
  modelTierAvailability,
  selectableModelEffortsForTier,
} from "./model-availability";
import { modelEffortsForTier, modelSupportsTier } from "./model-capabilities";
import { composerButtonClasses } from "./composer-control-style";
import type {
  ModelAvailability,
  SessionSettings,
  SessionSettingValues,
  SessionModelEffortOptions,
  SessionProviderCapabilities,
} from "@agentkib/web-client";
import {
  composerEffortText,
  composerModelCopy,
  modelAvailabilityHintText,
  type ComposerModelLocale,
} from "./composer-model-copy";
import { useDelayedBusy } from "./delayed-busy";
import "./composer-model-picker.css";

export type ComposerModelChange = {
  model?: string;
  effort?: string | null;
  serviceTierId?: string | null;
  restoreDefaults?: true;
};

type ComposerModelPage = "effort" | "models";

type ModelPreview = {
  scope: string;
  authority?: object;
  selection: Pick<SessionSettingValues, "modelId" | "effort" | "serviceTierId">;
};

export type ComposerModelPickerHandle = {
  open(page: ComposerModelPage): void;
};

function Button({
  variant,
  className = "",
  ...props
}: ComponentProps<"button"> & { variant: "ghost" | "outline" }) {
  return (
    <button
      className={`${composerButtonClasses} ${variant === "outline" ? "border-border bg-background" : ""} ${className}`}
      {...props}
    />
  );
}

function TooltipContent({ className, children }: ComponentProps<"div">) {
  return (
    <Tooltip.Portal>
      <Tooltip.Positioner side="top" sideOffset={4} className="isolate z-[100]">
        <Tooltip.Popup
          role="tooltip"
          className={`w-fit max-w-xs rounded-md border border-border px-2.5 py-1.5 text-xs font-medium shadow-lg ${className ?? "bg-foreground text-background"}`}
        >
          {children}
        </Tooltip.Popup>
      </Tooltip.Positioner>
    </Tooltip.Portal>
  );
}

// Older hosts only report the tier IDs.
const LEGACY_FAST_TIERS = ["fast", "priority"];

const effortParticles = (() => {
  let seed = 0x51a7c0de;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  return Array.from({ length: 18 }, () => ({
    x: random() * 100,
    y: 15 + random() * 70,
    size: 1.2 + random() * 1.5,
    opacity: 0.25 + random() * 0.5,
    drift: 1 + random() * 2,
    duration: 6 + random() * 6,
    delay: -random() * 18,
  }));
})();

/** Keep each CSS animation's phase while Fast ramps its playback rate. */
function useEffortMotion(element: HTMLDivElement | null, enabled: boolean, fast: boolean) {
  useEffect(() => {
    if (!enabled || !element) return;
    const media =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : undefined;
    const track = element.querySelector<HTMLElement>(".composer-effort-track");
    const measure = () => {
      const width = track && (track.clientWidth || track.getBoundingClientRect().width);
      if (width && width > 0) element.style.setProperty("--composer-track-width", String(width));
    };
    measure();
    const resize =
      track && typeof ResizeObserver === "function" ? new ResizeObserver(measure) : undefined;
    if (track) resize?.observe(track);
    const collect = () =>
      Array.from(
        new Set(
          Array.from(
            element.querySelectorAll<HTMLElement>(
              ".composer-effort-fill, .composer-effort-flow, .composer-effort-particle",
            ),
          ).flatMap((target) =>
            typeof target.getAnimations === "function" ? target.getAnimations() : [],
          ),
        ),
      ).filter(
        (animation) =>
          ["composer-fast-flow", "composer-fast-spectrum", "composer-particle-bob"].includes(
            (animation as CSSAnimation).animationName,
          ) && typeof animation.updatePlaybackRate === "function",
      );
    let animations = collect();
    let frame: number | undefined;
    const cancelFrame = () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = undefined;
    };
    const pause = () => {
      cancelFrame();
      for (const animation of animations) if (animation.playState !== "idle") animation.pause();
    };
    const sync = () => {
      cancelFrame();
      if (document.hidden || media?.matches) {
        pause();
        return;
      }
      animations = collect();
      const rates = animations.map((animation) => ({
        animation,
        from: animation.playbackRate,
        // CSS traverses the full track at 20px/s when WAAPI is absent. Fast
        // reaches 200px/s, while vertical drifting stays deliberately subtler.
        to: fast
          ? (animation as CSSAnimation).animationName === "composer-particle-bob"
            ? 2
            : 10
          : 1,
      }));
      for (const { animation } of rates) if (animation.playState !== "running") animation.play();
      if (!rates.some(({ from, to }) => from !== to)) return;
      const started = window.performance.now();
      const step = () => {
        const progress = Math.min(1, Math.max(0, (window.performance.now() - started) / 600));
        const eased = progress * progress * (3 - 2 * progress);
        for (const { animation, from, to } of rates)
          animation.updatePlaybackRate(from + (to - from) * eased);
        frame = progress < 1 ? window.requestAnimationFrame(step) : undefined;
      };
      frame = window.requestAnimationFrame(step);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    media?.addEventListener?.("change", sync);
    return () => {
      pause();
      resize?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      media?.removeEventListener?.("change", sync);
    };
  }, [element, enabled, fast]);
}

/** Select a model, its reasoning effort and any service tier supported by the host. */
export function ComposerModelPicker({
  locale,
  settings,
  selection: savedSelection,
  reportedSettings,
  displayFallback,
  modelNameFallback,
  retainedEffortOptions,
  disabled,
  triggerDisabled = false,
  saving,
  coalescedChanges = false,
  showDraftSelection = false,
  explicitModelDraft = false,
  loading = false,
  triggerLoading = false,
  readError,
  provider = settings?.provider,
  defaultAvailability,
  modelDefault = provider?.models.modelDefault,
  effortDefault = provider?.models.effortDefault,
  clearEffort = provider?.models.clearEffort ?? false,
  pickerRef,
  settingsAuthority,
  readOnly,
  terminalModel,
  terminalPickerVisible = true,
  terminalPickerOpen = false,
  onOpenTerminalPicker,
  side = "top",
  onOpen,
  onChange,
}: {
  locale: ComposerModelLocale;
  settings?: SessionSettings;
  selection?: SessionSettingValues;
  reportedSettings?: Pick<SessionSettingValues, "modelId" | "effort" | "serviceTierId">;
  displayFallback?: Pick<SessionSettingValues, "modelId" | "effort" | "serviceTierId"> & {
    name?: string;
  };
  /** A display label for a known native model when the catalog has no label. */
  modelNameFallback?: (modelId: string) => string | undefined;
  /** Last observed scale for the same authorized session, for display while the catalog is absent. */
  retainedEffortOptions?: SessionModelEffortOptions;
  disabled: boolean;
  triggerDisabled?: boolean;
  saving: boolean;
  coalescedChanges?: boolean;
  showDraftSelection?: boolean;
  explicitModelDraft?: boolean;
  loading?: boolean;
  triggerLoading?: boolean;
  readError?: string;
  provider?: SessionProviderCapabilities;
  /** Host-supplied availability for choosing the native default model option. */
  defaultAvailability?: ModelAvailability;
  /** A new session can delegate the model choice to the Agent. */
  modelDefault?: boolean;
  /**
   * No effort means the model's own default, as Claude Code and DeepSeek Harness report it, not an
   * unknown one.
   */
  effortDefault?: boolean;
  /** The host accepts clearing the effort without resetting the model or permissions. */
  clearEffort?: boolean;
  pickerRef?: Ref<ComposerModelPickerHandle>;
  /** A pending choice only applies to the executor and device which issued it. */
  settingsAuthority?: object;
  readOnly?: boolean;
  terminalModel?: boolean;
  terminalPickerVisible?: boolean;
  terminalPickerOpen?: boolean;
  onOpenTerminalPicker?: () => Promise<boolean>;
  /** Where the picker opens: above a composer at the bottom, below one at the top of a page. */
  side?: "top" | "bottom";
  onOpen: () => void;
  /** False rejects a write. True keeps its preview until the next authoritative read. */
  onChange: (change: ComposerModelChange) => Promise<boolean | void>;
}) {
  const copy = composerModelCopy[locale];
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<ComposerModelPage>("effort");
  const [terminalPickerPending, setTerminalPickerPending] = useState(false);
  const terminalPickerFlight = useRef(false);
  const triggerId = useId();
  const [popover] = useState(() => Popover.createHandle<ComposerModelPage>());
  const openState = useRef(false);
  const requestedPage = useRef<ComposerModelPage | undefined>(undefined);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const [preview, setPreview] = useState<ModelPreview>();
  const [writing, setWriting] = useState(false);
  const readingCatalog = !terminalModel && loading && !settings?.options.models.length;
  const showReading = useDelayedBusy(open && readingCatalog);
  const showWriting = useDelayedBusy(writing);
  const [draft, setDraft] = useState<{ scope: string; authority?: object; effort: string }>();
  const selectionScope = JSON.stringify([
    settings?.sessionId,
    settings?.revision,
    settings?.available,
    settings?.applicationStatus,
    settings?.current.modelId,
    settings?.current.effort,
    settings?.current.serviceTierId,
    savedSelection?.modelId,
    savedSelection?.effort,
    savedSelection?.serviceTierId,
    reportedSettings?.modelId,
    reportedSettings?.effort,
    reportedSettings?.serviceTierId,
  ]);
  const activePreview =
    preview?.scope === selectionScope && preview.authority === settingsAuthority
      ? preview
      : undefined;
  if (preview && !activePreview) setPreview(undefined);
  const selection = activePreview?.selection ?? savedSelection;
  const effortScope = JSON.stringify([
    selectionScope,
    selection?.modelId,
    selection?.effort,
    selection?.serviceTierId,
  ]);
  const draftEffort =
    draft?.scope === effortScope && draft.authority === settingsAuthority
      ? draft.effort
      : undefined;
  const setDraftEffort = (effort?: string) =>
    setDraft(
      effort === undefined
        ? undefined
        : { scope: effortScope, authority: settingsAuthority, effort },
    );
  const flight = useRef(false);
  const unknownEffortPointer = useRef<number | undefined>(undefined);
  const modelId = selection?.modelId;
  const liveReport =
    !activePreview && (reportedSettings?.modelId || reportedSettings?.effort)
      ? reportedSettings
      : undefined;
  const knownModel =
    liveReport?.modelId ?? modelId ?? (!activePreview ? settings?.current.modelId : undefined);
  const knownEffort = liveReport
    ? liveReport.effort
    : (selection?.effort ?? (!activePreview && !modelId ? settings?.current.effort : undefined));
  // A display fallback must never become the editable selection.
  const fallback =
    !activePreview && !knownModel && displayFallback?.modelId ? displayFallback : undefined;
  const displayModel = fallback?.modelId ?? knownModel;
  const displayEffort = knownEffort ?? fallback?.effort;
  const findModel = (id?: string) =>
    id
      ? settings?.options.models?.find((item) => item.id === id || item.resolvedModel === id)
      : undefined;
  const model = findModel(modelId);
  const displayOption = modelId === displayModel ? model : findModel(displayModel);
  const modelName = (id: string, option = findModel(id)) => {
    const hasLabel = (name?: string): name is string =>
      !!name && name !== id && name !== option?.id && name !== option?.resolvedModel;
    const catalogName = option?.name;
    if (hasLabel(catalogName)) return catalogName;
    const retainedName =
      !activePreview && displayFallback?.modelId === id ? displayFallback.name : undefined;
    if (hasLabel(retainedName)) return retainedName;
    return (
      modelNameFallback?.(id) ||
      (option?.resolvedModel && modelNameFallback?.(option.resolvedModel)) ||
      option?.name ||
      id
    );
  };
  const missingModelLabel = modelDefault ? copy.defaultModel : copy.modelSettings;
  const displayModelName = displayModel
    ? modelName(displayModel, displayOption)
    : missingModelLabel;
  const panelModel = fallback ? displayOption : model;
  const panelModelName =
    modelId && modelId !== displayModel ? modelName(modelId, model) : displayModelName;
  const selectedTier = selection?.serviceTierId ?? "";
  const effortModelId = modelId ?? displayModel;
  const retainedScale =
    !terminalModel &&
    !settings?.options.models?.length &&
    !!effortModelId &&
    retainedEffortOptions &&
    (retainedEffortOptions.id === effortModelId ||
      retainedEffortOptions.resolvedModel === effortModelId ||
      retainedEffortOptions.variants?.some((item) => item.id === effortModelId))
      ? retainedEffortOptions
      : undefined;
  const effortModel = panelModel ?? retainedScale;
  const nativeVariants = provider?.models.selection === "variants";
  const variants = nativeVariants ? panelModel?.variants : undefined;
  const effortTier = selectedTier || (retainedScale && fallback?.serviceTierId);
  const efforts = nativeVariants
    ? modelEffortsForTier(effortModel, effortTier || undefined)
    : (effortModel?.efforts ?? []);
  const fastTierIds = provider?.models.fastTierIds ?? LEGACY_FAST_TIERS;
  const isFastTier = (id: string) => fastTierIds.includes(id);
  // The model's default effort runs; the slider shows where it stands.
  const followsDefault = effortDefault === true && !!settings?.available && !selection?.effort;
  const defaultEffort = model?.defaultEffort ?? retainedScale?.defaultEffort;
  const effort =
    draftEffort ??
    selection?.effort ??
    (fallback && displayEffort) ??
    (followsDefault ? defaultEffort : undefined);
  const effortIndex = effort ? efforts.indexOf(effort) : -1;
  const peak = effortIndex >= 0 && effortIndex === efforts.length - 1;
  const effortText = (value: string) => composerEffortText(locale, value);
  const savedNextTurn =
    !activePreview &&
    !showDraftSelection &&
    !terminalModel &&
    settings?.available &&
    hasManagedPreparedSettings(settings) &&
    settings.applicationStatus === "pending" &&
    settings.selected?.modelId
      ? settings.selected
      : undefined;
  const nextTurnModelId = savedNextTurn?.modelId;
  const nextTurnModelName = nextTurnModelId ? modelName(nextTurnModelId) : undefined;
  const nextTurnEffort = savedNextTurn?.effort;
  const modelLabel = nextTurnModelName ?? displayModelName;
  const hasDisplaySelection = !!nextTurnModelName || !!displayModel || modelDefault;
  const showsEffort =
    !terminalModel && !!displayModel && (!panelModel || panelModel.efforts.length > 0);
  const triggerLabel =
    terminalModel || readOnly
      ? terminalModel
        ? copy.model
        : copy.modelSettings
      : showsEffort
        ? copy.chooseEffort
        : copy.chooseModel;
  const overviewLabel = showsEffort && !readOnly ? copy.chooseEffort : copy.modelSettings;
  const writable = settings?.available && !readOnly && !disabled && !loading && !saving && !writing;
  const displayedTier =
    selection?.serviceTierId ?? liveReport?.serviceTierId ?? fallback?.serviceTierId ?? "";
  const displayFast = isFastTier(displayedTier);
  const offeredTiers =
    settings?.options.serviceTiers?.filter((item) =>
      panelModel?.serviceTierIds?.includes(item.id),
    ) ?? [];
  const standardTier = offeredTiers.find(({ id }) => id === "standard" || id === "default");
  const standardId = standardTier?.id ?? "";
  const tierAvailability = (tier: string) =>
    modelTierAvailability(panelModel, tier || undefined, effort);
  const permitsTier = (tier: string) =>
    (!variants || modelSupportsTier(panelModel, tier || undefined, effort)) &&
    !isModelAvailabilityBlocked(tierAvailability(tier));
  const alternateTiers = offeredTiers.filter(({ id }) => id !== standardId);
  const fastTier = alternateTiers.find(({ id }) => isFastTier(id));
  const tierMenu = alternateTiers.length > 1 || (alternateTiers.length > 0 && !fastTier);
  const menuTiers = standardTier
    ? offeredTiers
    : [{ id: "", name: copy.speeds.standard }, ...offeredTiers];
  const fastTargetTier = displayFast ? standardId : (fastTier?.id ?? "");
  const fastTargetAvailability = fastTier ? tierAvailability(fastTargetTier) : undefined;
  const fastBlockedByAvailability =
    !!fastTier && !displayFast && isModelAvailabilityBlocked(fastTargetAvailability);
  const fastTargetHint = fastBlockedByAvailability
    ? modelAvailabilityHintText(locale, fastTargetAvailability)
    : undefined;
  const fastSupported = !!fastTier && permitsTier(fastTargetTier);
  // An agent that knows no service tiers at all (DeepSeek Harness) has no Fast mode to offer.
  const tiered =
    !settings ||
    settings.options.serviceTiers?.length > 0 ||
    settings.options.models?.some((item) => !!item.serviceTierIds?.length);
  // DSH lists models under their provider; so does this, once there is more than one.
  const grouped = new Set(settings?.options.models?.map((item) => item.group)).size > 1;
  // An effort or tier-only write may target another model until a selection is known.
  const tierWritable = writable && !fallback && settings?.writable.serviceTier?.available;
  const fastWritable = tierWritable && fastSupported;
  const effortNeedsModel = settings?.writable.effort?.reason === "native-model-unconfirmed";
  const effortWritable =
    writable &&
    !fallback &&
    !retainedScale &&
    (settings?.writable.effort?.available || (effortNeedsModel && explicitModelDraft));
  const resolvedDefaultAvailability =
    defaultAvailability ?? defaultCatalogModelAvailability(settings);
  const defaultBlocked = isModelAvailabilityBlocked(resolvedDefaultAvailability);
  const defaultHint = modelAvailabilityHintText(locale, resolvedDefaultAvailability);
  const restoresDefaults = settings?.writable.restoreDefaults?.available === true;
  const clearsEffort = !restoresDefaults && clearEffort && !!selection?.effort;
  const clearEffortAvailability = clearsEffort
    ? modelEffortAvailability(panelModel, null, displayedTier || undefined)
    : undefined;
  const clearEffortBlocked = clearsEffort && isModelAvailabilityBlocked(clearEffortAvailability);
  const resetBlockedByAvailability = clearsEffort ? clearEffortBlocked : defaultBlocked;
  const resetBlockedHint = clearsEffort
    ? modelAvailabilityHintText(locale, clearEffortAvailability)
    : defaultHint;
  const resetLabel = clearsEffort ? copy.useDefaultEffort : copy.reset;
  const onlyEffort = efforts.length === 1 ? efforts[0] : undefined;
  const onlyEffortAvailability = onlyEffort
    ? modelEffortAvailability(panelModel, onlyEffort, effortTier || undefined)
    : undefined;
  const onlyEffortBlocked = isModelAvailabilityBlocked(onlyEffortAvailability);
  const onlyEffortHint = modelAvailabilityHintText(locale, onlyEffortAvailability);
  const effectiveSelectionAvailability =
    !activePreview && !showDraftSelection && settings?.nextTurnModelAvailability !== undefined
      ? settings.nextTurnModelAvailability
      : panelModel
        ? modelSelectionAvailability(panelModel, {
            effort,
            serviceTierId: displayedTier || undefined,
          })
        : settings?.nextTurnModelAvailability;
  const effectiveSelectionBlocked =
    !terminalModel && isModelAvailabilityBlocked(effectiveSelectionAvailability);
  const effectiveSelectionHint = modelAvailabilityHintText(locale, effectiveSelectionAvailability);
  const showInheritOnly =
    !terminalModel &&
    !effectiveSelectionBlocked &&
    !!displayModel &&
    !displayOption &&
    !!settings?.options.models?.length &&
    settings.nextTurnModelAvailability?.available === true;
  const safeAlternative =
    effectiveSelectionBlocked && writable
      ? findSafeModelAlternative(settings, selection, fastTierIds)
      : undefined;
  const activeEffortAvailability = effort
    ? modelEffortAvailability(panelModel, effort, effortTier || undefined)
    : undefined;
  const activeEffortBlocked =
    !isModelAvailabilityBlocked(modelOptionAvailability(panelModel)) &&
    isModelAvailabilityBlocked(activeEffortAvailability);
  const activeEffortHint = activeEffortBlocked
    ? modelAvailabilityHintText(locale, activeEffortAvailability)
    : undefined;
  useEffortMotion(popup, open && page === "effort", displayFast);

  useImperativeHandle(
    pickerRef,
    () => ({
      open(next) {
        if (triggerDisabled) return;
        if (openState.current) {
          setPage(next);
          return;
        }
        requestedPage.current = next;
        popover.open(triggerId);
      },
    }),
    [popover, triggerId, triggerDisabled],
  );

  useEffect(() => {
    unknownEffortPointer.current = undefined;
  }, [effortScope]);
  useEffect(() => {
    if (!triggerDisabled || !openState.current) return;
    openState.current = false;
    requestedPage.current = undefined;
    setOpen(false);
    setDraft(undefined);
  }, [triggerDisabled]);

  async function change(value: ComposerModelChange) {
    if (!writable || flight.current) return;
    if (
      !canApplyModelChange(settings, selection, value, {
        defaultAvailability: resolvedDefaultAvailability,
        nativeVariants,
      })
    )
      return;
    if (coalescedChanges && isComposerModelDraft(value)) {
      setDraftEffort(undefined);
      void onChange(value);
      return;
    }
    flight.current = true;
    const changesVariantFamily = nativeVariants && value.model !== undefined;
    const next: ModelPreview = {
      scope: selectionScope,
      authority: settingsAuthority,
      selection: value.restoreDefaults
        ? modelDefault
          ? {}
          : (settings?.defaults ?? {})
        : {
            modelId: value.model ?? selection?.modelId,
            effort:
              value.effort === undefined && !changesVariantFamily
                ? selection?.effort
                : (value.effort ?? undefined),
            serviceTierId:
              value.serviceTierId === undefined && !changesVariantFamily
                ? selection?.serviceTierId
                : (value.serviceTierId ?? undefined),
          },
    };
    setDraftEffort(undefined);
    setPreview(next);
    setWriting(true);
    let accepted = false;
    try {
      accepted = (await onChange(value)) === true;
    } catch {
      // The caller reports the operation error. Remove its unconfirmed values here.
    } finally {
      flight.current = false;
      setWriting(false);
      if (!accepted) setPreview((current) => (current === next ? activePreview : current));
    }
  }

  const defaultSelected = followsDefault && draftEffort === undefined;
  const hasKnownEffort = !!effort && (!efforts.length || effortIndex >= 0);
  const effortLabel = defaultSelected
    ? copy.defaultEffort
    : hasKnownEffort
      ? effortText(effort)
      : copy.effortLabel;
  const neutralEffort = defaultSelected || !hasKnownEffort;
  const modelEffort = terminalModel
    ? undefined
    : nextTurnModelId
      ? (nextTurnEffort ?? (effortDefault ? findModel(nextTurnModelId)?.defaultEffort : undefined))
      : (displayEffort ??
        (followsDefault && displayModel === effortModelId ? defaultEffort : undefined));
  const triggerEffort = modelEffort && effortText(modelEffort);
  const triggerValue = [modelLabel, triggerEffort, displayFast && copy.fast]
    .filter(Boolean)
    .join(" · ");
  if (triggerLoading && !terminalModel && !nextTurnModelName && !displayModel)
    return <ComposerLoadingPlaceholder control="model" />;
  return (
    <Popover.Root
      handle={popover}
      open={open && !triggerDisabled}
      onOpenChange={(next) => {
        if (next === openState.current || (next && triggerDisabled)) return;
        openState.current = next;
        setOpen(next);
        setDraftEffort(undefined);
        unknownEffortPointer.current = undefined;
        if (next) {
          setPage(requestedPage.current ?? "effort");
          requestedPage.current = undefined;
          onOpen();
        }
      }}
    >
      <Tooltip.Root>
        <Tooltip.Trigger
          id={triggerId}
          render={
            <Popover.Trigger
              handle={popover}
              id={triggerId}
              payload={page}
              disabled={triggerDisabled}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  className={`h-8 min-w-8 max-w-64 gap-1.5 rounded-full px-2 text-sm font-normal pointer-coarse:h-11 pointer-coarse:min-w-11 ${hasDisplaySelection ? "composer-model-trigger" : "relative after:invisible after:ps-5 after:content-[attr(aria-label)]"}`}
                  aria-label={
                    !hasDisplaySelection ? copy.modelSettings : `${triggerLabel}: ${triggerValue}`
                  }
                  aria-busy={writing || undefined}
                />
              }
            />
          }
        >
          {hasDisplaySelection ? (
            <>
              {effectiveSelectionBlocked && (
                <TriangleAlert
                  className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                  aria-hidden="true"
                />
              )}
              <span className="min-w-0 truncate">{modelLabel}</span>{" "}
              {triggerEffort && (
                <span className="composer-model-trigger-effort shrink-0 text-muted-foreground">
                  {triggerEffort}
                </span>
              )}
            </>
          ) : (
            !showWriting && (
              <SlidersHorizontal
                className="absolute size-4 text-muted-foreground"
                aria-hidden="true"
              />
            )
          )}
          {showWriting ? (
            <LoaderCircle
              className="size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin"
              aria-hidden="true"
            />
          ) : (
            hasDisplaySelection && (
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            )
          )}
        </Tooltip.Trigger>
        <TooltipContent>
          <div>{hasDisplaySelection ? triggerValue : overviewLabel}</div>
          {effectiveSelectionBlocked && effectiveSelectionHint && (
            <div className="font-normal opacity-85">
              {copy.nextTurnUnavailable} · {effectiveSelectionHint}
            </div>
          )}
        </TooltipContent>
      </Tooltip.Root>
      <Popover.Portal>
        <Popover.Positioner
          side={side}
          align="end"
          sideOffset={8}
          collisionPadding={12}
          className="composer-model-positioner z-[100]"
        >
          <Popover.Popup
            ref={setPopup}
            aria-busy={loading || saving || writing || undefined}
            aria-label={
              terminalModel ? copy.model : page === "models" ? copy.chooseModel : overviewLabel
            }
            className="composer-model-popup w-64 max-w-[calc(100vw-24px)] rounded-2xl border border-border bg-popover p-3 text-popover-foreground shadow-xl outline-none dark:border-white/15 dark:bg-[#2b2b2b]"
            data-peak={peak || undefined}
            data-fast={displayFast || undefined}
          >
            {!terminalModel && !loading && readError && (
              <div className="mb-2 flex flex-col items-start gap-1 px-1">
                <p role="status" className="text-xs text-destructive-text">
                  {readError}
                </p>
                <Button type="button" variant="ghost" className="h-7 px-2 text-xs" onClick={onOpen}>
                  {copy.retryModelRead}
                </Button>
              </div>
            )}
            <Popover.Viewport className="composer-model-viewport">
              <div key={page} className="composer-model-page" data-page={page}>
                {terminalModel ? (
                  <div className="grid gap-2.5 px-1">
                    <Popover.Title className="break-words text-sm font-medium">
                      {displayModelName}
                    </Popover.Title>
                    {terminalPickerVisible && (
                      <Button
                        type="button"
                        variant="outline"
                        className="h-8 w-full justify-center gap-1.5 rounded-lg border border-border bg-muted/60 px-3 text-sm font-medium text-foreground shadow-xs hover:bg-muted dark:border-white/15 dark:bg-white/10 dark:hover:bg-white/15"
                        disabled={
                          !onOpenTerminalPicker || terminalPickerOpen || terminalPickerPending
                        }
                        onClick={async () => {
                          if (
                            !onOpenTerminalPicker ||
                            terminalPickerOpen ||
                            terminalPickerFlight.current
                          )
                            return;
                          terminalPickerFlight.current = true;
                          setTerminalPickerPending(true);
                          try {
                            await onOpenTerminalPicker();
                          } catch {
                            // The session action reports the dispatch failure.
                          } finally {
                            terminalPickerFlight.current = false;
                            setTerminalPickerPending(false);
                          }
                        }}
                      >
                        <Terminal className="size-3.5 shrink-0" aria-hidden="true" />
                        <span>{copy.openTerminalModel}</span>
                      </Button>
                    )}
                  </div>
                ) : readOnly && efforts.length < 2 ? (
                  <div className="grid gap-2 px-1">
                    <Popover.Title className="break-words text-sm font-medium">
                      {displayModelName}
                    </Popover.Title>
                    {displayEffort && (
                      <p className="text-sm text-muted-foreground">{effortText(displayEffort)}</p>
                    )}
                  </div>
                ) : page === "models" ? (
                  <>
                    <Popover.Title className="mb-2 px-1 text-sm font-normal text-muted-foreground">
                      {copy.model}
                    </Popover.Title>
                    <div
                      role="group"
                      aria-label={copy.chooseModel}
                      className="max-h-[min(24rem,60vh)] overflow-y-auto"
                    >
                      {readingCatalog ? (
                        <div aria-label={copy.readingModels} className="min-h-32 space-y-1">
                          {showReading &&
                            [64, 80, 56].map((width) => (
                              <div
                                key={width}
                                className="flex h-9 items-center rounded-lg bg-foreground/5 px-2"
                              >
                                <span
                                  className="h-2.5 rounded-full bg-foreground/15 motion-safe:animate-pulse"
                                  style={{ width: `${width}%` }}
                                />
                              </div>
                            ))}
                        </div>
                      ) : (
                        <Button
                          type="button"
                          variant="ghost"
                          className={`mb-1 w-full justify-start rounded-lg px-2 text-left font-normal ${
                            defaultHint ? "h-auto min-h-9 py-1.5" : "h-9"
                          } ${
                            writable && restoresDefaults && defaultBlocked
                              ? "cursor-not-allowed text-muted-foreground opacity-60 hover:bg-transparent hover:text-muted-foreground"
                              : ""
                          }`}
                          aria-pressed={modelDefault ? !modelId : undefined}
                          aria-disabled={
                            writable && restoresDefaults && defaultBlocked ? "true" : undefined
                          }
                          aria-describedby={defaultHint ? `${triggerId}-default-hint` : undefined}
                          data-model-availability={
                            defaultBlocked
                              ? "unavailable"
                              : resolvedDefaultAvailability?.available === true &&
                                  resolvedDefaultAvailability.verification === "on-use"
                                ? "on-use"
                                : undefined
                          }
                          disabled={!writable || !restoresDefaults}
                          onClick={(event) => {
                            if (defaultBlocked) {
                              event.preventDefault();
                              return;
                            }
                            if (!nativeVariants) setPage("effort");
                            void change({ restoreDefaults: true });
                          }}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{copy.defaultModel}</span>
                            {defaultHint && (
                              <span
                                id={`${triggerId}-default-hint`}
                                className="block text-xs leading-4 text-muted-foreground"
                              >
                                {defaultHint}
                              </span>
                            )}
                          </span>
                        </Button>
                      )}
                      {settings?.options.models?.map((item, index, models) => {
                        const rowAvailability = modelOptionAvailability(item);
                        const rowBlocked = isModelAvailabilityBlocked(rowAvailability);
                        const rowHint = modelAvailabilityHintText(locale, rowAvailability);
                        const rowHintId = rowHint ? `${triggerId}-model-hint-${index}` : undefined;
                        const rowLocked = !writable || !settings.writable.model?.available;
                        return (
                          <Fragment key={item.id}>
                            {grouped && item.group && item.group !== models[index - 1]?.group && (
                              <div className="px-2 pt-2 pb-1 text-xs text-muted-foreground">
                                {item.group}
                              </div>
                            )}
                            <Button
                              type="button"
                              variant="ghost"
                              className={`w-full justify-between gap-3 rounded-lg px-2 text-left font-normal ${
                                rowHint ? "h-auto min-h-9 py-1.5" : "h-9"
                              } ${
                                !rowLocked && rowBlocked
                                  ? "cursor-not-allowed text-muted-foreground opacity-60 hover:bg-transparent hover:text-muted-foreground"
                                  : ""
                              }`}
                              aria-pressed={model?.id === item.id}
                              aria-disabled={!rowLocked && rowBlocked ? "true" : undefined}
                              aria-describedby={rowHintId}
                              data-model-availability={
                                rowBlocked
                                  ? "unavailable"
                                  : rowAvailability?.available === true &&
                                      rowAvailability.verification === "on-use"
                                    ? "on-use"
                                    : undefined
                              }
                              disabled={rowLocked}
                              onClick={(event) => {
                                if (rowBlocked) {
                                  event.preventDefault();
                                  return;
                                }
                                if (
                                  !nativeVariants ||
                                  item.efforts?.length ||
                                  item.serviceTierIds?.length
                                )
                                  setPage("effort");
                                if (model?.id === item.id && !effortNeedsModel) return;
                                if (nativeVariants) {
                                  const supported = selectableModelEffortsForTier(
                                    item,
                                    selection?.serviceTierId,
                                  );
                                  const nextEffort =
                                    coalescedChanges &&
                                    selection?.effort &&
                                    settings.writable.effort?.available &&
                                    supported.length
                                      ? nearestComposerEffort(
                                          selection.effort,
                                          supported,
                                          item.defaultEffort &&
                                            supported.includes(item.defaultEffort)
                                            ? item.defaultEffort
                                            : undefined,
                                        )
                                      : undefined;
                                  void change({
                                    model: item.id,
                                    ...(nextEffort && { effort: nextEffort }),
                                  });
                                  return;
                                }
                                const currentTierAllowed =
                                  !selection?.serviceTierId ||
                                  (item.serviceTierIds?.includes(selection.serviceTierId) ===
                                    true &&
                                    !isModelAvailabilityBlocked(
                                      modelTierAvailability(
                                        item,
                                        selection.serviceTierId,
                                        selection?.effort,
                                      ),
                                    ));
                                const effectiveTier = currentTierAllowed
                                  ? selection?.serviceTierId
                                  : undefined;
                                const selectableEfforts = selectableModelEffortsForTier(
                                  item,
                                  effectiveTier,
                                );
                                const recommendedEffort =
                                  item.defaultEffort &&
                                  selectableEfforts.includes(item.defaultEffort)
                                    ? item.defaultEffort
                                    : undefined;
                                const nextEffort =
                                  coalescedChanges && selection?.effort
                                    ? nearestComposerEffort(
                                        selection.effort,
                                        selectableEfforts,
                                        recommendedEffort,
                                      )
                                    : (recommendedEffort ??
                                      (clearEffort ? undefined : selectableEfforts[0]));
                                const keepCurrentEffort =
                                  !!selection?.effort &&
                                  selectableEfforts.includes(selection.effort);
                                void change({
                                  model: item.id,
                                  // A default effort stays the default of the model chosen.
                                  ...((settings.writable.effort?.available || effortNeedsModel) &&
                                  !followsDefault &&
                                  !keepCurrentEffort &&
                                  (nextEffort !== undefined || clearEffort || !effortDefault)
                                    ? { effort: nextEffort ?? null }
                                    : {}),
                                  ...(settings.writable.serviceTier?.available &&
                                  selection?.serviceTierId &&
                                  !currentTierAllowed
                                    ? { serviceTierId: null }
                                    : {}),
                                });
                              }}
                            >
                              {rowHint ? (
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate">{modelName(item.id, item)}</span>
                                  <span
                                    id={rowHintId}
                                    className="block text-xs leading-4 text-muted-foreground"
                                  >
                                    {rowHint}
                                  </span>
                                </span>
                              ) : (
                                <span className="truncate">{modelName(item.id, item)}</span>
                              )}
                              {model?.id === item.id && (
                                <Check
                                  className="size-4 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                              )}
                            </Button>
                          </Fragment>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex items-start justify-between gap-2">
                      {tierMenu ? (
                        <Menu.Root modal={false}>
                          <Menu.Trigger
                            aria-label={copy.speed}
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                className="size-7 rounded-lg p-0 text-muted-foreground"
                              />
                            }
                          >
                            <ComposerFastIcon active={displayFast} className="size-4" />
                          </Menu.Trigger>
                          <Menu.Portal>
                            <Menu.Positioner
                              side="bottom"
                              align="start"
                              sideOffset={4}
                              className="isolate z-[100]"
                            >
                              <Menu.Popup
                                aria-label={copy.speed}
                                className="max-h-(--available-height) w-64 max-w-[calc(100vw-24px)] overflow-auto rounded-xl bg-popover p-1.5 text-popover-foreground shadow-lg ring-1 ring-border/80 outline-none"
                              >
                                <Menu.RadioGroup
                                  value={displayedTier || standardId}
                                  onValueChange={(id) => {
                                    if (
                                      tierWritable &&
                                      permitsTier(id) &&
                                      id !== (displayedTier || standardId)
                                    )
                                      void change({ serviceTierId: id || null });
                                  }}
                                >
                                  {menuTiers.map((tier) => {
                                    const tierAvail = tierAvailability(tier.id);
                                    const tierHint = modelAvailabilityHintText(locale, tierAvail);
                                    return (
                                      <Menu.RadioItem
                                        key={tier.id}
                                        value={tier.id}
                                        label={tier.name}
                                        closeOnClick
                                        disabled={!tierWritable || !permitsTier(tier.id)}
                                        className="flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none data-highlighted:bg-accent data-disabled:opacity-50"
                                      >
                                        <span className="min-w-0 flex-1 break-words">
                                          <span className="block">{tier.name}</span>
                                          {"description" in tier && tier.description && (
                                            <span className="block text-xs text-muted-foreground">
                                              {tier.description}
                                            </span>
                                          )}
                                          {tierHint && (
                                            <span className="block text-xs text-muted-foreground">
                                              {tierHint}
                                            </span>
                                          )}
                                        </span>
                                        <Menu.RadioItemIndicator>
                                          <Check className="size-4" aria-hidden="true" />
                                        </Menu.RadioItemIndicator>
                                      </Menu.RadioItem>
                                    );
                                  })}
                                </Menu.RadioGroup>
                              </Menu.Popup>
                            </Menu.Positioner>
                          </Menu.Portal>
                        </Menu.Root>
                      ) : fastTierIds.length > 0 &&
                        tiered &&
                        (!nativeVariants ||
                          displayFast ||
                          !!panelModel?.serviceTierIds?.some(isFastTier)) ? (
                        <Tooltip.Root>
                          <Tooltip.Trigger
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                className={`size-7 rounded-lg p-0 ${
                                  displayFast
                                    ? "composer-effort-color bg-muted"
                                    : tierWritable && fastBlockedByAvailability
                                      ? "cursor-not-allowed text-muted-foreground opacity-50 hover:bg-transparent"
                                      : "text-muted-foreground"
                                }`}
                                aria-label={copy.fast}
                                aria-pressed={displayFast}
                                aria-disabled={
                                  tierWritable && fastBlockedByAvailability ? "true" : undefined
                                }
                                disabled={
                                  !tierWritable || (!fastSupported && !fastBlockedByAvailability)
                                }
                                onClick={(event) => {
                                  if (!fastWritable) {
                                    event.preventDefault();
                                    return;
                                  }
                                  void change({
                                    serviceTierId: displayFast ? standardId || null : fastTier!.id,
                                  });
                                }}
                              />
                            }
                          >
                            <ComposerFastIcon active={displayFast} className="size-4" />
                          </Tooltip.Trigger>
                          <TooltipContent className="border-border bg-popover text-popover-foreground dark:bg-[#2b2b2b]">
                            <span className="block">{fastTier?.name ?? copy.fast}</span>
                            {fastTier?.description && (
                              <span className="block font-normal text-muted-foreground">
                                {fastTier.description}
                              </span>
                            )}
                            {fastTargetHint && (
                              <span className="block font-normal text-muted-foreground">
                                {fastTargetHint}
                              </span>
                            )}
                          </TooltipContent>
                        </Tooltip.Root>
                      ) : (
                        // Keeps the title centred between the corners.
                        <span className="size-7 shrink-0" aria-hidden="true" />
                      )}
                      <div className="min-w-0 flex-1 text-center">
                        <Popover.Title
                          className={`text-sm font-medium ${neutralEffort ? "text-muted-foreground" : "composer-effort-color"}`}
                        >
                          {showsEffort ? (
                            <>
                              <span className="sr-only">{copy.chooseEffort}: </span>
                              {effortLabel}
                            </>
                          ) : (
                            overviewLabel
                          )}
                        </Popover.Title>
                        <Button
                          type="button"
                          variant="ghost"
                          className="h-5 max-w-full gap-0.5 rounded-md px-1 text-xs font-normal text-muted-foreground"
                          aria-label={
                            hasDisplaySelection
                              ? `${copy.chooseModel}: ${panelModelName}`
                              : copy.chooseModel
                          }
                          onClick={() => setPage("models")}
                        >
                          <span className="truncate">
                            {hasDisplaySelection ? panelModelName : copy.model}
                          </span>
                          <ChevronRight className="size-3" aria-hidden="true" />
                        </Button>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        className={`size-7 rounded-full p-0 text-muted-foreground ${
                          !(clearsEffort ? !effortWritable : !writable || !restoresDefaults) &&
                          resetBlockedByAvailability
                            ? "cursor-not-allowed opacity-50 hover:bg-transparent"
                            : ""
                        }`}
                        aria-label={resetLabel}
                        aria-disabled={
                          !(clearsEffort ? !effortWritable : !writable || !restoresDefaults) &&
                          resetBlockedByAvailability
                            ? "true"
                            : undefined
                        }
                        title={
                          resetBlockedByAvailability && resetBlockedHint
                            ? `${resetLabel} · ${resetBlockedHint}`
                            : resetLabel
                        }
                        disabled={clearsEffort ? !effortWritable : !writable || !restoresDefaults}
                        onClick={(event) => {
                          if (resetBlockedByAvailability) {
                            event.preventDefault();
                            return;
                          }
                          void change(clearsEffort ? { effort: null } : { restoreDefaults: true });
                        }}
                      >
                        {showReading ? (
                          <LoaderCircle
                            className="size-3.5 motion-safe:animate-spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <RotateCcw className="size-4" aria-hidden="true" />
                        )}
                      </Button>
                    </div>
                    {effectiveSelectionBlocked && effectiveSelectionHint && (
                      <div
                        role="status"
                        className="mt-2 space-y-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-xs text-foreground"
                      >
                        <p className="font-medium text-amber-800 dark:text-amber-200">
                          {copy.nextTurnUnavailable} · {effectiveSelectionHint}
                        </p>
                        {writable && (safeAlternative || settings?.writable.model?.available) && (
                          <Button
                            type="button"
                            variant="outline"
                            className="h-7 w-full justify-center rounded-md px-2 text-xs font-medium"
                            onClick={() => {
                              if (safeAlternative) void change(safeAlternative.change);
                              else setPage("models");
                            }}
                          >
                            {safeAlternative
                              ? copy.switchToModel.replace(
                                  "{model}",
                                  modelName(safeAlternative.modelId, safeAlternative.model),
                                )
                              : copy.chooseAvailableModel}
                          </Button>
                        )}
                      </div>
                    )}
                    {!effectiveSelectionBlocked && (showInheritOnly || effectiveSelectionHint) && (
                      <p className="mt-1 text-center text-xs text-muted-foreground">
                        {showInheritOnly ? copy.inheritOnly : effectiveSelectionHint}
                      </p>
                    )}
                    {efforts.length > 1 && (
                      <Slider.Root
                        value={Math.max(0, effortIndex)}
                        min={0}
                        max={efforts.length - 1}
                        step={1}
                        largeStep={1}
                        thumbAlignment="edge"
                        disabled={!effortWritable}
                        onValueChange={(value) => {
                          unknownEffortPointer.current = undefined;
                          setDraftEffort(efforts[value]);
                        }}
                        onValueCommitted={(value) => {
                          const targetEffort = efforts[value];
                          if (
                            effortWritable &&
                            targetEffort &&
                            targetEffort !== selection?.effort &&
                            !isModelAvailabilityBlocked(
                              modelEffortAvailability(
                                panelModel,
                                targetEffort,
                                effortTier || undefined,
                              ),
                            )
                          )
                            void change({ effort: targetEffort });
                        }}
                        className={`mt-2 h-7 w-full rounded-lg px-2.5 text-sm ${effortWritable ? "" : "opacity-50 grayscale"}`}
                      >
                        <Slider.Control
                          className="composer-effort-track relative flex h-7 w-full touch-none items-center select-none"
                          onPointerDownCapture={(event) => {
                            if (event.button === 0)
                              unknownEffortPointer.current =
                                effortWritable && effortIndex < 0 ? event.pointerId : undefined;
                          }}
                          onPointerUp={(event) => {
                            if (unknownEffortPointer.current !== event.pointerId) return;
                            unknownEffortPointer.current = undefined;
                            // Unknown is displayed at the first stop. BaseUI does not commit
                            // an unchanged numeric zero, but choosing it is an explicit choice.
                            // A drag that changed the draft uses BaseUI's normal commit instead.
                            if (
                              effortWritable &&
                              effortIndex < 0 &&
                              !isModelAvailabilityBlocked(
                                modelEffortAvailability(
                                  panelModel,
                                  efforts[0],
                                  effortTier || undefined,
                                ),
                              )
                            )
                              void change({ effort: efforts[0] });
                          }}
                          onPointerCancel={() => {
                            unknownEffortPointer.current = undefined;
                          }}
                          onLostPointerCapture={() => {
                            unknownEffortPointer.current = undefined;
                          }}
                        >
                          <Slider.Track className="relative h-6 w-full overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
                            <Slider.Indicator
                              className="composer-effort-fill overflow-hidden rounded-full"
                              data-known={effortIndex >= 0 && !neutralEffort}
                            >
                              <span
                                className="composer-effort-flow absolute inset-0"
                                aria-hidden="true"
                              >
                                {[0, 1].flatMap((layer) =>
                                  effortParticles.map((particle, index) => (
                                    <span
                                      key={`${layer}-${index}`}
                                      className="composer-effort-particle"
                                      style={
                                        {
                                          left: `${particle.x + layer * 100}%`,
                                          top: `${particle.y}%`,
                                          width: particle.size,
                                          height: particle.size,
                                          opacity: particle.opacity,
                                          "--particle-bob-distance": `${particle.drift}px`,
                                          "--particle-bob-duration": `${particle.duration}s`,
                                          "--particle-bob-delay": `${particle.delay}s`,
                                        } as CSSProperties
                                      }
                                    />
                                  )),
                                )}
                              </span>
                            </Slider.Indicator>
                          </Slider.Track>
                          <div
                            className={`pointer-events-none absolute inset-x-3.5 flex justify-between ${peak ? "invisible" : ""}`}
                            aria-hidden="true"
                          >
                            {efforts.map((item) => (
                              <span key={item} className="size-1 rounded-full bg-white/40" />
                            ))}
                          </div>
                          <Slider.Thumb
                            aria-label={copy.chooseEffort}
                            aria-describedby={
                              activeEffortHint ? `${triggerId}-effort-hint` : undefined
                            }
                            aria-valuetext={
                              activeEffortHint
                                ? `${effortLabel} · ${activeEffortHint}`
                                : defaultSelected && defaultEffort
                                  ? `${copy.defaultEffort} · ${effortText(defaultEffort)}`
                                  : effortLabel
                            }
                            onKeyDown={(event) => {
                              if (
                                effortWritable &&
                                effortIndex < 0 &&
                                ["Home", "ArrowLeft", "ArrowDown", "PageDown"].includes(
                                  event.key,
                                ) &&
                                !isModelAvailabilityBlocked(
                                  modelEffortAvailability(
                                    panelModel,
                                    efforts[0],
                                    effortTier || undefined,
                                  ),
                                )
                              ) {
                                event.preventDefault();
                                void change({ effort: efforts[0] });
                              }
                            }}
                            className={`size-7 rounded-full border shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-violet-400 focus-visible:ring-offset-2 ${neutralEffort ? (defaultSelected ? "border-muted-foreground/40 bg-muted-foreground/20" : "border-dashed border-muted-foreground/60 bg-popover") : "border-black/5 bg-white"}`}
                          />
                        </Slider.Control>
                      </Slider.Root>
                    )}
                    {activeEffortHint && efforts.length > 1 && (
                      <p
                        id={`${triggerId}-effort-hint`}
                        role="status"
                        className="mt-1.5 text-center text-xs text-amber-700 dark:text-amber-300"
                      >
                        {activeEffortHint}
                      </p>
                    )}
                    {onlyEffort && effort !== onlyEffort && (
                      <div className="mt-2 space-y-1">
                        <Button
                          type="button"
                          variant="outline"
                          className={`h-7 w-full rounded-lg px-2.5 text-sm ${
                            effortWritable && onlyEffortBlocked
                              ? "cursor-not-allowed text-muted-foreground opacity-60 hover:bg-transparent"
                              : ""
                          }`}
                          aria-label={`${copy.chooseEffort}: ${effortText(onlyEffort)}`}
                          aria-disabled={effortWritable && onlyEffortBlocked ? "true" : undefined}
                          aria-describedby={
                            onlyEffortHint ? `${triggerId}-only-effort-hint` : undefined
                          }
                          disabled={!effortWritable}
                          onClick={(event) => {
                            if (onlyEffortBlocked) {
                              event.preventDefault();
                              return;
                            }
                            void change({ effort: onlyEffort });
                          }}
                        >
                          {effortText(onlyEffort)}
                        </Button>
                        {onlyEffortHint && (
                          <p
                            id={`${triggerId}-only-effort-hint`}
                            className="text-center text-xs text-muted-foreground"
                          >
                            {onlyEffortHint}
                          </p>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            </Popover.Viewport>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
