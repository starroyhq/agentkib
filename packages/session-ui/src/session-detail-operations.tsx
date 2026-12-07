import { ChevronRight, SlidersHorizontal } from "lucide-react";
import type { ReactNode } from "react";
import type { SessionPlatform } from "./session-platform";

export function SessionDetailOperations({
  open,
  title,
  labels,
  onOpenChange,
  onShowModal,
  embedded,
  controls,
  extra,
  sessionInfo,
  buttonClassName,
  Dialog,
}: {
  open: boolean;
  title: string;
  labels: { details?: string; preferences: string; close: string };
  onOpenChange: (open: boolean) => void;
  onShowModal: (modal: "metadata" | "preferences") => void;
  embedded?: boolean;
  controls?: (shortcuts: ReactNode, sessionInfo?: ReactNode) => ReactNode;
  extra?: ReactNode;
  sessionInfo?: ReactNode;
  buttonClassName?: string;
  Button?: SessionPlatform["components"]["Button"];
  Dialog: SessionPlatform["components"]["SessionDialog"];
}) {
  const openPreferences = () => {
    onOpenChange(false);
    onShowModal("preferences");
  };
  const preferencesRow = !embedded ? (
    <div
      data-operation-card=""
      className="overflow-hidden rounded-xl border border-border/75 bg-card"
    >
      <button
        type="button"
        data-operation-row=""
        className={`flex min-h-12 w-full cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left text-sm text-foreground transition-colors hover:bg-muted/35 focus-visible:bg-muted/50 focus-visible:outline-none ${buttonClassName ?? ""}`}
        onClick={openPreferences}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <SlidersHorizontal aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{labels.preferences}</span>
        </span>
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      </button>
    </div>
  ) : null;
  const shortcuts = (
    <>
      {extra}
      {preferencesRow}
    </>
  );
  // Keep the execution controls' receipt reconciliation mounted when the panel closes.
  if (controls) return controls(shortcuts, sessionInfo);
  if (!open) return null;
  return (
    <Dialog
      panel
      title={title}
      closeLabel={labels.close}
      onClose={() => onOpenChange(false)}
      className="sm:max-w-[520px] md:max-w-[520px]"
      bodyClassName="space-y-4 leading-5"
    >
      {shortcuts}
      {sessionInfo}
    </Dialog>
  );
}
