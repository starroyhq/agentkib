import { useLayoutEffect, useRef, type RefObject } from "react";

export const fileDockMaxPercent = 55;

/** Sliding the reserved column also moves the separator and the conversation edge. */
export function useArtifactDockMotion(
  open: boolean,
  width: RefObject<number> | undefined,
  setPresent: (present: boolean) => void,
) {
  const panel = useRef<HTMLDivElement>(null);
  const moving = useRef(false);
  const wasOpen = useRef(open);
  const offset = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const changed = open !== wasOpen.current;
    wasOpen.current = open;
    const node = panel.current;
    const from = offset.current;
    offset.current = undefined;
    if (!width) return;
    if (
      !changed ||
      !node?.animate ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      if (!open) setPresent(false);
      return;
    }

    // Keep the sheet at its normal width while its share of the row grows or shrinks.
    const available = node.parentElement?.clientWidth;
    const size = available
      ? Math.min(width.current, (available * fileDockMaxPercent) / 100)
      : width.current;
    const expanded = `${size}px`;
    moving.current = true;
    const animation = node.animate(
      {
        "--artifact-slide-width": [expanded, expanded],
        maxWidth: [from ?? (open ? "0px" : expanded), open ? expanded : "0px"],
      },
      { duration: 180, easing: "cubic-bezier(0, 0, 0.2, 1)", fill: "both" },
    );
    animation.onfinish = () => {
      moving.current = false;
      if (open) animation.cancel();
      else setPresent(false);
    };
    return () => {
      // A toggle during travel starts at the current position.
      if (animation.playState === "running") offset.current = getComputedStyle(node).maxWidth;
      moving.current = false;
      animation.onfinish = null;
      animation.cancel();
    };
  }, [open, width, setPresent]);
  return { panel, moving };
}
