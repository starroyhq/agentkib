import { LoaderCircle } from "lucide-react";
import { useDelayedBusy } from "../../delayed-busy";
import type { ComposerSendPresentation } from "./composer-send-state";

export function ComposerSendStatusBar({
  presentation,
  delayedVisible: controlledDelayedVisible,
}: {
  presentation: ComposerSendPresentation;
  /** Shared U44 300ms delay state so the status bar and disabled submit button reveal together. */
  delayedVisible?: boolean;
}) {
  const internalDelayedVisible = useDelayedBusy(
    controlledDelayedVisible === undefined && presentation.showBar && presentation.delayed,
  );
  const delayedVisible = controlledDelayedVisible ?? internalDelayedVisible;
  const visible = presentation.showBar && (!presentation.delayed || delayedVisible);

  if (!visible || !presentation.label) return null;

  return (
    <div
      data-slot="composer-send-state"
      data-send-state={presentation.state}
      data-send-substate={presentation.substate}
      data-tone={presentation.tone}
      aria-live="polite"
      aria-atomic="true"
      aria-busy={presentation.showSpinner || undefined}
      className="flex min-h-6 items-center justify-between gap-2 px-3 pt-0.5 text-xs leading-4"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {presentation.showSpinner ? (
          <LoaderCircle
            aria-hidden="true"
            className="size-3 shrink-0 motion-safe:animate-spin"
            data-slot="composer-send-state-spinner"
          />
        ) : presentation.showDot ? (
          <span
            aria-hidden="true"
            data-slot="composer-send-state-dot"
            data-pulse={presentation.pulseDot ? "" : undefined}
            className="size-[6px] shrink-0 rounded-full"
          />
        ) : null}
        <span className="min-w-0 truncate" title={presentation.label}>
          {presentation.label}
        </span>
      </div>
      {presentation.hint && (
        <span
          data-slot="composer-send-state-hint"
          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] leading-none font-normal"
        >
          {presentation.hint}
        </span>
      )}
    </div>
  );
}
