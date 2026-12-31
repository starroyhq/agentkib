import { ArrowUp } from "lucide-react";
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
  // Compaction activity and usage reconciliation already have an icon/state source in the
  // composer controls and context-usage gauge. Keep this location quiet. A completed boundary
  // retains only the useful jump action as an icon with an accessible name and tooltip.
  if (state.kind !== "completed" || !onJumpToBoundary) return null;
  return (
    <button
      type="button"
      data-slot="compaction-jump-boundary"
      aria-label={words.jumpToLatestBoundary}
      title={words.jumpToLatestBoundary}
      className="mx-auto inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      onClick={() => onJumpToBoundary(state.boundaryEventId)}
    >
      <ArrowUp aria-hidden="true" className="size-3.5 shrink-0" />
    </button>
  );
}
