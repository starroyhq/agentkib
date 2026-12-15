import type { ReactNode } from "react";
import { LoaderCircle, LockKeyhole } from "lucide-react";
import { DelayedSpinner } from "./loading-feedback";
import { useDelayedBusy } from "./delayed-busy";
import { useSessionPlatform } from "./session-platform";

export type SessionStatusSlotTone = "amber" | "red" | "blue" | "muted";

export interface SessionStatusSlotAction {
  id: string;
  generation?: number;
  label: string;
  variant?: "primary" | "outline" | "ghost";
  disabled?: boolean;
  busy?: boolean;
  onClick: () => void;
}

export interface SessionStatusSlotProps {
  slot?: "A" | "B";
  /** Use the existing status and action styling in place of the composer. */
  composerLock?: boolean;
  tone: SessionStatusSlotTone;
  label: string;
  scope?: string;
  accessory?: ReactNode;
  busy?: boolean;
  /** Render the spinner immediately when the caller has already enforced the 300ms U44 threshold. */
  busyImmediate?: boolean;
  actions?: readonly SessionStatusSlotAction[];
  className?: string;
}

const slotToneClass: Record<SessionStatusSlotTone, string> = {
  amber:
    "border-amber-500/30 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-500/10 dark:text-amber-200",
  red: "border-red-500/30 bg-red-50 text-red-800 dark:border-red-400/25 dark:bg-red-500/10 dark:text-red-300",
  blue: "border-blue-500/30 bg-blue-50 text-blue-800 dark:border-blue-400/25 dark:bg-blue-500/10 dark:text-blue-300",
  muted:
    "border-border/80 bg-muted/40 text-foreground dark:border-border/70 dark:bg-muted/25 dark:text-foreground",
};

const dotToneClass: Record<SessionStatusSlotTone, string> = {
  amber: "bg-amber-600 dark:bg-amber-400",
  red: "bg-red-600 dark:bg-red-400",
  blue: "bg-blue-600 dark:bg-blue-400",
  muted: "bg-muted-foreground",
};

const actionOutlineToneClass: Record<SessionStatusSlotTone, string> = {
  amber:
    "border-amber-500/40 bg-amber-500/10 text-amber-950 hover:bg-amber-500/15 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-100 dark:hover:bg-amber-400/20",
  red: "border-red-500/40 bg-red-500/10 text-red-900 hover:bg-red-500/15 dark:border-red-400/35 dark:bg-red-400/10 dark:text-red-100 dark:hover:bg-red-400/20",
  blue: "border-blue-500/40 bg-blue-500/10 text-blue-900 hover:bg-blue-500/15 dark:border-blue-400/35 dark:bg-blue-400/10 dark:text-blue-100 dark:hover:bg-blue-400/20",
  muted: "border-border bg-background text-foreground hover:bg-muted",
};

/**
 * Single-line fixed-height session status bar (Slot A / Slot B).
 * Supports zero, one, or multiple right-side actions without layout shift.
 */
export function SessionStatusSlot({
  slot = "B",
  composerLock = false,
  tone,
  label,
  scope,
  accessory,
  busy = false,
  busyImmediate = false,
  actions = [],
  className,
}: SessionStatusSlotProps) {
  const {
    components: { Button },
  } = useSessionPlatform();
  const delayedSpinner = useDelayedBusy(busy && !busyImmediate);
  const showSpinner = busyImmediate ? busy : delayedSpinner;

  return (
    <div
      data-session-status-slot={composerLock ? undefined : slot}
      data-session-composer-lock={composerLock ? "" : undefined}
      data-tone={tone}
      aria-busy={busy || undefined}
      className={`mx-auto flex w-full max-w-3xl items-center justify-between gap-2 border px-3 py-1 text-xs leading-4 ${composerLock ? "min-h-[54px] rounded-2xl" : "min-h-9 rounded-lg"} ${slotToneClass[tone]} ${className ?? ""}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        {showSpinner ? (
          <LoaderCircle aria-hidden="true" className="size-3 shrink-0 motion-safe:animate-spin" />
        ) : composerLock ? (
          <LockKeyhole aria-hidden="true" className="size-4 shrink-0" />
        ) : (
          <span
            aria-hidden="true"
            className={`size-[7px] shrink-0 rounded-full ${dotToneClass[tone]}`}
          />
        )}
        <span role="status" className="min-w-0 truncate font-medium">
          {label}
        </span>
        {accessory}
        {scope && (
          <span className="shrink-0 rounded border border-current/20 bg-current/5 px-1.5 py-0.5 text-[11px] leading-none font-normal">
            {scope}
          </span>
        )}
      </div>
      {actions.length > 0 && (
        <div className="flex shrink-0 items-center gap-1.5">
          {actions.map((action) => {
            const variant = action.variant ?? "outline";
            return (
              <Button
                key={
                  action.generation === undefined ? action.id : `${action.id}:${action.generation}`
                }
                type="button"
                size="xs"
                variant={variant === "primary" ? "default" : variant}
                disabled={action.disabled}
                aria-busy={action.busy || undefined}
                className={`h-[26px] shrink-0 rounded-[7px] px-2.5 text-xs font-medium disabled:opacity-35 ${
                  variant === "outline"
                    ? actionOutlineToneClass[tone]
                    : variant === "ghost"
                      ? "text-current hover:bg-current/10"
                      : ""
                }`}
                onClick={action.onClick}
              >
                {action.busy && (
                  <span className="grid size-3 shrink-0 place-items-center" aria-hidden="true">
                    <DelayedSpinner active />
                  </span>
                )}
                {action.label}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}
