import type { ConversationEvent } from "@agentkib/web-client";

export type ContextUsageLevel = "none" | "normal" | "high" | "critical" | "compacting";

export const CONTEXT_USAGE_HIGH_THRESHOLD = 80;
export const CONTEXT_USAGE_CRITICAL_THRESHOLD = 92;

/** Presentation-only severity tier for the context usage indicator. */
export function resolveContextUsageLevel(percent?: number, compacting = false): ContextUsageLevel {
  if (compacting) return "compacting";
  if (percent === undefined || !Number.isFinite(percent)) return "none";
  if (percent >= CONTEXT_USAGE_CRITICAL_THRESHOLD) return "critical";
  if (percent >= CONTEXT_USAGE_HIGH_THRESHOLD) return "high";
  return "normal";
}

export interface CompactionBoundaryMeta {
  /** 1-based ordinal among the compaction markers currently loaded in the transcript. */
  ordinalInLoaded: number;
  /** Total compaction markers currently loaded in the transcript. */
  totalLoaded: number;
  /** True only for the most recent compaction marker in the loaded transcript. */
  isLatest: boolean;
  /** Loaded non-boundary message blocks (user, assistant, report) preceding this marker. */
  precedingLoadedMessages: number;
  /** Loaded user turns preceding this marker in the current page. */
  precedingLoadedUserTurns: number;
  /** True when the event page reports an unloaded earlier cursor. */
  hasEarlierPage: boolean;
  /** True when an earlier page exists and this view provides a loader callback to fetch it. */
  canLoadEarlier: boolean;
  /** Present only if the protocol supplies summary text on the boundary event itself. */
  summaryText?: string;
}

export interface TranscriptCompactionProjection {
  /** Message index of the latest loaded compaction marker block, or -1 when none exist. */
  latestBoundaryMessageIndex: number;
  /** Event ID of the latest loaded compaction marker, if any. */
  latestBoundaryEventId?: string;
  /** Number of compaction marker events loaded in the transcript. */
  boundaryCount: number;
  /** Number of non-boundary message blocks positioned strictly before the latest loaded marker. */
  beforeLatestBoundaryMessageCount: number;
  /** Number of loaded user turns positioned strictly before the latest loaded marker. */
  beforeLatestBoundaryUserTurnCount: number;
  /** Per-marker metadata keyed by event ID. */
  boundaryMeta: ReadonlyMap<string, CompactionBoundaryMeta>;
}

interface CompactionMessageLike {
  role: "assistant" | "user" | "report" | "boundary";
  events: readonly Pick<ConversationEvent, "id" | "content">[];
}

export interface ProjectTranscriptCompactionOptions {
  /** True when the event page has an unloaded earlier cursor. */
  hasEarlierPage?: boolean;
  /** True when an earlier page exists and this view can load it. */
  canLoadEarlier?: boolean;
}

/** Projects compaction markers and preceding loaded record counts strictly from loaded events. */
export function projectTranscriptCompaction(
  messages: readonly CompactionMessageLike[],
  options: ProjectTranscriptCompactionOptions = {},
): TranscriptCompactionProjection {
  const hasEarlierPage = Boolean(options.hasEarlierPage);
  const canLoadEarlier = hasEarlierPage && Boolean(options.canLoadEarlier);
  let latestBoundaryMessageIndex = -1;
  let latestBoundaryEventId: string | undefined;
  let totalLoaded = 0;

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== "boundary" || message.events.length === 0) continue;
    latestBoundaryMessageIndex = i;
    latestBoundaryEventId = message.events.at(-1)?.id;
    totalLoaded += message.events.length;
  }

  const boundaryMeta = new Map<string, CompactionBoundaryMeta>();
  if (totalLoaded === 0) {
    return {
      latestBoundaryMessageIndex: -1,
      latestBoundaryEventId: undefined,
      boundaryCount: 0,
      beforeLatestBoundaryMessageCount: 0,
      beforeLatestBoundaryUserTurnCount: 0,
      boundaryMeta,
    };
  }

  let loadedMessagesSoFar = 0;
  let loadedUserTurnsSoFar = 0;
  let ordinal = 0;
  let beforeLatestBoundaryMessageCount = 0;
  let beforeLatestBoundaryUserTurnCount = 0;

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "boundary") {
      for (const event of message.events) {
        ordinal += 1;
        const summaryText =
          typeof event.content === "string" && event.content.trim()
            ? event.content.trim()
            : undefined;
        boundaryMeta.set(event.id, {
          ordinalInLoaded: ordinal,
          totalLoaded,
          isLatest: ordinal === totalLoaded,
          precedingLoadedMessages: loadedMessagesSoFar,
          precedingLoadedUserTurns: loadedUserTurnsSoFar,
          hasEarlierPage,
          canLoadEarlier,
          summaryText,
        });
      }
      continue;
    }

    loadedMessagesSoFar += 1;
    const isUserTurn = message.role === "user";
    if (isUserTurn) loadedUserTurnsSoFar += 1;
    if (i < latestBoundaryMessageIndex) {
      beforeLatestBoundaryMessageCount += 1;
      if (isUserTurn) beforeLatestBoundaryUserTurnCount += 1;
    }
  }

  return {
    latestBoundaryMessageIndex,
    latestBoundaryEventId,
    boundaryCount: totalLoaded,
    beforeLatestBoundaryMessageCount,
    beforeLatestBoundaryUserTurnCount,
    boundaryMeta,
  };
}

export interface CompactionAttributionEpisode {
  scopeKey: string;
  /** True only when the transcript page was already loaded when this compaction started. */
  hadLoadedPage: boolean;
  /** Persistent (non-ephemeral) event IDs already present when compaction started. */
  baselineEventIds: ReadonlySet<string>;
  /** Compaction boundary event IDs already present when compaction started. */
  baselineBoundaryIds: ReadonlySet<string>;
  /** Verified compaction boundary event ID newly emitted after this compaction began. */
  attributedBoundaryId?: string;
}

/** Captures the loaded transcript baseline at the moment a compaction episode starts. */
export function createCompactionAttributionEpisode(
  scopeKey: string,
  events?: readonly Pick<ConversationEvent, "id" | "kind" | "ephemeral">[] | null,
): CompactionAttributionEpisode {
  if (!events) {
    return {
      scopeKey,
      hadLoadedPage: false,
      baselineEventIds: new Set(),
      baselineBoundaryIds: new Set(),
    };
  }
  const baselineEventIds = new Set<string>();
  const baselineBoundaryIds = new Set<string>();
  for (const event of events) {
    if (event.ephemeral) continue;
    baselineEventIds.add(event.id);
    if (event.kind === "compaction-boundary") baselineBoundaryIds.add(event.id);
  }
  return {
    scopeKey,
    hadLoadedPage: true,
    baselineEventIds,
    baselineBoundaryIds,
  };
}

/**
 * Returns a compaction boundary ID only when it can be attributed to the active compaction
 * episode: the page was already loaded at start, the boundary was absent from the baseline,
 * and it appears strictly after all baseline events in page order so prepended earlier pages
 * from top pagination are never misattributed.
 */
export function findAttributedCompactionBoundary(
  events: readonly Pick<ConversationEvent, "id" | "kind" | "ephemeral">[] | null | undefined,
  episode: CompactionAttributionEpisode | undefined,
): string | undefined {
  if (!episode || !episode.hadLoadedPage || !events?.length) return undefined;
  if (episode.attributedBoundaryId) {
    return events.some(
      (event) =>
        !event.ephemeral &&
        event.kind === "compaction-boundary" &&
        event.id === episode.attributedBoundaryId,
    )
      ? episode.attributedBoundaryId
      : undefined;
  }
  let maxBaselineIndex = -1;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (!event.ephemeral && episode.baselineEventIds.has(event.id)) {
      maxBaselineIndex = i;
    }
  }
  if (episode.baselineEventIds.size > 0 && maxBaselineIndex === -1) {
    return undefined;
  }
  for (let i = events.length - 1; i > maxBaselineIndex; i--) {
    const event = events[i]!;
    if (
      !event.ephemeral &&
      event.kind === "compaction-boundary" &&
      !episode.baselineBoundaryIds.has(event.id)
    ) {
      return event.id;
    }
  }
  return undefined;
}

export type CompactionLiveMode =
  | "queue-primary"
  | "queue-alternate"
  | "queue-supported"
  | "edit-only"
  | "readonly";

export type CompactionComposerQueueState =
  | { mode: "queue-primary" }
  | { mode: "queue-alternate"; shortcut: string }
  | { mode: "unavailable" }
  | { mode: "readonly" };

export type CompactionLiveBannerState =
  | { kind: "compacting"; mode: CompactionLiveMode; alternateShortcut?: string }
  | { kind: "completed"; boundaryEventId: string }
  | { kind: "awaiting-usage" };

/** Pure presentation resolver for the non-blocking compaction banner above the composer. */
export function resolveCompactionLiveBannerState({
  online,
  suppressed = false,
  compacting,
  afterCompaction,
  usageReason,
  usageState,
  composerEditable,
  queueSubmit,
  queueAddSupported = false,
  attributedBoundaryEventId,
}: {
  online: boolean;
  suppressed?: boolean;
  compacting: boolean;
  afterCompaction: boolean;
  usageReason?: string;
  usageState?: string;
  composerEditable: boolean;
  queueSubmit?: CompactionComposerQueueState;
  queueAddSupported?: boolean;
  attributedBoundaryEventId?: string;
}): CompactionLiveBannerState | null {
  if (!online || suppressed) return null;
  if (compacting) {
    if (!composerEditable) return { kind: "compacting", mode: "readonly" };
    if (queueSubmit) {
      if (queueSubmit.mode === "readonly") {
        return { kind: "compacting", mode: "readonly" };
      }
      if (queueSubmit.mode === "queue-primary") {
        return { kind: "compacting", mode: "queue-primary" };
      }
      if (queueSubmit.mode === "queue-alternate") {
        return {
          kind: "compacting",
          mode: "queue-alternate",
          alternateShortcut: queueSubmit.shortcut,
        };
      }
      return { kind: "compacting", mode: "edit-only" };
    }
    return {
      kind: "compacting",
      mode: queueAddSupported ? "queue-supported" : "edit-only",
    };
  }
  const awaitingUsage =
    afterCompaction || (usageReason === "compaction-completed" && usageState !== "ready");
  if (!awaitingUsage) return null;
  if (attributedBoundaryEventId) {
    return { kind: "completed", boundaryEventId: attributedBoundaryEventId };
  }
  return { kind: "awaiting-usage" };
}

/** Finds the latest loaded compaction boundary event ID in a page of conversation events. */
export function latestCompactionBoundaryId(
  events?: readonly Pick<ConversationEvent, "id" | "kind">[],
): string | undefined {
  if (!events?.length) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.kind === "compaction-boundary") return events[i]!.id;
  }
  return undefined;
}
