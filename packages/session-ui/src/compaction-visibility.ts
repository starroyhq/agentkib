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
  /** 1-based ordinal among the compaction boundaries currently loaded in the transcript. */
  ordinalInLoaded: number;
  /** Total compaction boundaries currently loaded in the transcript. */
  totalLoaded: number;
  /** True only for the most recent compaction boundary in the loaded transcript. */
  isLatest: boolean;
  /** Loaded user or worker-report turns preceding this boundary in the current page. */
  precedingLoadedTurns: number;
  /** True when the event page still has an unloaded earlier cursor. */
  hasUnloadedEarlier: boolean;
  /** Present only if the protocol supplies summary text on the boundary event itself. */
  summaryText?: string;
}

export interface TranscriptCompactionProjection {
  /** Message index of the latest compaction boundary block, or -1 when none exist. */
  latestBoundaryMessageIndex: number;
  /** Event ID of the latest compaction boundary, if any. */
  latestBoundaryEventId?: string;
  /** Number of compaction boundary events loaded in the transcript. */
  boundaryCount: number;
  /** Number of non-boundary message blocks strictly before the latest compaction boundary. */
  outOfWindowMessageCount: number;
  /** Number of loaded user/report turns strictly before the latest compaction boundary. */
  outOfWindowTurnCount: number;
  /** Per-boundary event metadata keyed by event ID. */
  boundaryMeta: ReadonlyMap<string, CompactionBoundaryMeta>;
}

interface CompactionMessageLike {
  role: "assistant" | "user" | "report" | "boundary";
  events: readonly Pick<ConversationEvent, "id" | "content">[];
}

/** Projects compaction boundaries and out-of-window message ranges strictly from loaded events. */
export function projectTranscriptCompaction(
  messages: readonly CompactionMessageLike[],
  hasUnloadedEarlier = false,
): TranscriptCompactionProjection {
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
      outOfWindowMessageCount: 0,
      outOfWindowTurnCount: 0,
      boundaryMeta,
    };
  }

  let loadedTurnsSoFar = 0;
  let ordinal = 0;
  let outOfWindowMessageCount = 0;
  let outOfWindowTurnCount = 0;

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
          precedingLoadedTurns: loadedTurnsSoFar,
          hasUnloadedEarlier,
          summaryText,
        });
      }
      continue;
    }

    const isTurnEntry = message.role === "user" || message.role === "report";
    if (isTurnEntry) loadedTurnsSoFar += 1;
    if (i < latestBoundaryMessageIndex) {
      outOfWindowMessageCount += 1;
      if (isTurnEntry) outOfWindowTurnCount += 1;
    }
  }

  return {
    latestBoundaryMessageIndex,
    latestBoundaryEventId,
    boundaryCount: totalLoaded,
    outOfWindowMessageCount,
    outOfWindowTurnCount,
    boundaryMeta,
  };
}

export type CompactionLiveMode = "queue" | "wait" | "readonly";

export type CompactionLiveBannerState =
  | { kind: "compacting"; mode: CompactionLiveMode }
  | { kind: "completed"; latestBoundaryEventId?: string };

/** Pure presentation resolver for the non-blocking compaction banner above the composer. */
export function resolveCompactionLiveBannerState({
  online,
  suppressed = false,
  compacting,
  afterCompaction,
  usageReason,
  composerEditable,
  queueAddAvailable,
  latestBoundaryEventId,
}: {
  online: boolean;
  suppressed?: boolean;
  compacting: boolean;
  afterCompaction: boolean;
  usageReason?: string;
  composerEditable: boolean;
  queueAddAvailable: boolean;
  latestBoundaryEventId?: string;
}): CompactionLiveBannerState | null {
  if (!online || suppressed) return null;
  if (compacting) {
    const mode: CompactionLiveMode = !composerEditable
      ? "readonly"
      : queueAddAvailable
        ? "queue"
        : "wait";
    return { kind: "compacting", mode };
  }
  if (afterCompaction || usageReason === "compaction-completed") {
    return { kind: "completed", latestBoundaryEventId };
  }
  return null;
}

/** Finds the latest compaction boundary event ID in a page of conversation events. */
export function latestCompactionBoundaryId(
  events?: readonly Pick<ConversationEvent, "id" | "kind">[],
): string | undefined {
  if (!events?.length) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.kind === "compaction-boundary") return events[i]!.id;
  }
  return undefined;
}
