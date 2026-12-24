import { ArrowUp, CheckCircle2, LoaderCircle } from "lucide-react";
import type { CompactionLiveBannerState } from "./compaction-visibility";
import { compactionVisibilityText } from "./compaction-visibility-copy";
import "./compaction-visibility.css";

export interface CompactionLiveBannerProps {
  state: CompactionLiveBannerState;
  locale: string;
  onJumpToBoundary?: (eventId: string) => void;
}

/**
 * Non-blocking compaction hint rendered above the composer.
 * Uses `role="note"` so it never duplicates the transcript's single `role="status"` line.
 */
export function CompactionLiveBanner({
  state,
  locale,
  onJumpToBoundary,
}: CompactionLiveBannerProps) {
  const words = compactionVisibilityText(locale);
  if (state.kind === "compacting") {
    const text =
      state.mode === "queue-primary"
        ? words.liveCompactingQueuePrimary
        : state.mode === "queue-alternate"
          ? words.liveCompactingQueueAlternate.replace("{shortcut}", state.alternateShortcut ?? "")
          : state.mode === "queue-supported"
            ? words.liveCompactingQueueSupported
            : state.mode === "edit-only"
              ? words.liveCompactingEditOnly
              : words.liveCompactingReadOnly;
    return (
      <div
        role="note"
        data-slot="compaction-live-banner"
        data-compaction-mode={state.mode}
        className="mx-auto flex w-full max-w-3xl items-center gap-2 rounded-xl border px-3 py-1.5 text-xs leading-5"
      >
        <LoaderCircle
          aria-hidden="true"
          className="size-3.5 shrink-0 motion-safe:animate-spin motion-reduce:animate-none"
        />
        <span className="min-w-0 flex-1">{text}</span>
      </div>
    );
  }

  if (state.kind === "awaiting-usage") {
    return (
      <div
        role="note"
        data-slot="compaction-awaiting-usage-hint"
        className="mx-auto flex w-full max-w-3xl items-center gap-2 rounded-xl border px-3 py-1.5 text-xs leading-5"
      >
        <LoaderCircle
          aria-hidden="true"
          className="size-3.5 shrink-0 motion-safe:animate-spin motion-reduce:animate-none"
        />
        <span className="min-w-0 flex-1">{words.awaitingUsage}</span>
      </div>
    );
  }

  return (
    <div
      role="note"
      data-slot="compaction-completed-hint"
      className="mx-auto flex w-full max-w-3xl items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-xs leading-5"
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0">{words.completedAwaitingUsage}</span>
      </span>
      {onJumpToBoundary && (
        <button
          type="button"
          data-slot="compaction-jump-boundary"
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-current/25 bg-current/5 px-2 text-xs font-medium hover:bg-current/10 focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => onJumpToBoundary(state.boundaryEventId)}
        >
          <ArrowUp aria-hidden="true" className="size-3 shrink-0" />
          <span>{words.jumpToLatestBoundary}</span>
        </button>
      )}
    </div>
  );
}
