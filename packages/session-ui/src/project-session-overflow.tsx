import { useState, type FocusEvent } from "react";
import { catalogCopy } from "./catalog-copy";
import { animateSidebarFold } from "./sidebar-fold-motion";
import { SessionContinuationDot, type sessionGroupActivity } from "./session-continuation";

export function useDirectoryFocusedSession() {
  const [focused, setFocused] = useState<string>();
  const recordFocus = (target: EventTarget | null) => {
    const anchor =
      target instanceof Element
        ? target.closest<HTMLElement>("[data-session-menu-row]")?.dataset.directoryAnchor
        : undefined;
    setFocused(anchor?.slice("session:".length));
  };
  return {
    focused,
    onFocusCapture: (event: FocusEvent) => recordFocus(event.target),
    onBlurCapture: (event: FocusEvent) => {
      if (
        !(event.relatedTarget instanceof Node) ||
        !event.currentTarget.contains(event.relatedTarget)
      )
        setFocused(undefined);
    },
  };
}

export function ProjectSessionOverflow({
  listId,
  expanded,
  onToggle,
  locale,
  activity,
  className,
}: {
  listId: string;
  expanded: boolean;
  onToggle: () => void;
  locale: keyof typeof catalogCopy;
  activity?: ReturnType<typeof sessionGroupActivity>;
  className: string;
}) {
  const copy = catalogCopy[locale];
  const label = expanded ? copy.showFewerSessions : copy.showMoreSessions;
  return (
    <button
      type="button"
      className={`flex w-full items-center justify-between rounded-lg pr-3 text-left text-xs text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring ${className}`}
      aria-controls={listId}
      aria-expanded={expanded}
      aria-label={!expanded && activity?.label ? `${label}, ${activity.label}` : label}
      onClick={(event) =>
        animateSidebarFold(event.currentTarget.ownerDocument.getElementById(listId), onToggle)
      }
    >
      {label}
      {!expanded && activity?.label && (
        <SessionContinuationDot
          label={activity.label}
          waiting={activity.waiting > 0}
          active={activity.waiting === 0 && activity.running > 0}
        />
      )}
    </button>
  );
}
