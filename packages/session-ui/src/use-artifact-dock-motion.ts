import { useContext, useLayoutEffect, useRef, type RefObject } from "react";
import { ActivityDockContext } from "./session-activity-dock";
import type { PanelImperativeHandle } from "react-resizable-panels";

export const conversationMinWidth = 420;
export const fileDockMaxPercent = 60;
// Keep the existing resizable-panel hit area, including the space outside the 1px line.
export const dockResizeTarget = { coarse: 20, fine: 10 };

/** Sliding the reserved column also moves the separator and the conversation edge. */
export function useArtifactDockMotion(
  open: boolean,
  width: RefObject<number> | undefined,
  wasOpen: RefObject<boolean> | undefined,
  setPresent: (present: boolean) => void,
) {
  const reserve = useContext(ActivityDockContext)?.reserve;
  const panelApi = useRef<PanelImperativeHandle>(null);
  const panel = useRef<HTMLDivElement>(null);
  const moving = useRef<Animation | null>(null);
  const offset = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!wasOpen) return;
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
    const available =
      (node.parentElement?.clientWidth ?? 0) - (node.previousElementSibling?.clientWidth ?? 0);
    const size =
      available > 0
        ? Math.min(
            width.current,
            (available * fileDockMaxPercent) / 100,
            Math.max(0, available - conversationMinWidth),
          )
        : width.current;
    const expanded = `${size}px`;
    const animation = node.animate(
      {
        "--artifact-slide-width": [expanded, expanded],
        maxWidth: [from ?? (open ? "0px" : expanded), open ? expanded : "0px"],
      },
      { duration: 260, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" },
    );
    moving.current = animation;
    if (open && available > 0) reserve?.(available, size, animation);
    // The resize library snapshots its drag origin on document capture. Hand it the
    // visible size first so grabbing the moving handle does not jump to the end.
    const separator = node.previousElementSibling;
    const grab = (event: PointerEvent) => {
      if (event.button !== 0 || !separator || !(event.target instanceof Node)) return;
      if (!separator.contains(event.target)) {
        if (!node.parentElement?.contains(event.target)) return;
        const rect = separator.getBoundingClientRect();
        const size = window.matchMedia?.("(pointer:coarse)").matches
          ? dockResizeTarget.coarse
          : dockResizeTarget.fine;
        if (!rect.width || Math.abs(event.clientX - (rect.x + rect.width / 2)) > size / 2) return;
      }
      panelApi.current?.resize(node.getBoundingClientRect().width);
      animation.finish();
    };
    if (open) window.addEventListener("pointerdown", grab, true);
    animation.onfinish = () => {
      window.removeEventListener("pointerdown", grab, true);
      moving.current = null;
      if (open) animation.cancel();
      else setPresent(false);
    };
    return () => {
      window.removeEventListener("pointerdown", grab, true);
      // A toggle during travel starts at the current position.
      if (animation.playState === "running") offset.current = getComputedStyle(node).maxWidth;
      moving.current = null;
      animation.onfinish = null;
      animation.cancel();
    };
  }, [open, width, wasOpen, setPresent, reserve]);

  useLayoutEffect(() => {
    const node = panel.current;
    const separator = node?.previousElementSibling;
    const shell = node?.closest<HTMLElement>("[data-session-panel-shell]");
    if (!width || !shell || !separator || !node || typeof ResizeObserver === "undefined") return;

    // Mirror the actual layout before paint. The toolbar must not start a second transition.
    const observer = new ResizeObserver(([entry]) => {
      const pixels = entry.contentRect.width;
      const target = parseFloat(getComputedStyle(node).getPropertyValue("--artifact-slide-width"));
      const opacity = target ? Math.min(1, pixels / (target * 0.6)) : 1;
      shell.style.setProperty("--right-panel-width", `${pixels}px`);
      shell.style.setProperty("--right-panel-divider-opacity", String(opacity));
    });
    shell.setAttribute("data-right-panel-docked", "");
    observer.observe(node);

    const drag = new MutationObserver(() => {
      const active = separator.getAttribute("data-separator") === "active";
      shell.classList.toggle("app-shell-right-panel-resizing", active);
    });
    drag.observe(separator, { attributes: true, attributeFilter: ["data-separator"] });
    return () => {
      observer.disconnect();
      drag.disconnect();
      shell.classList.remove("app-shell-right-panel-resizing");
      shell.removeAttribute("data-right-panel-docked");
      shell.style.removeProperty("--right-panel-width");
      shell.style.removeProperty("--right-panel-divider-opacity");
    };
  }, [width]);
  return { panel, panelApi, moving };
}
