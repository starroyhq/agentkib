import { useLayoutEffect, useRef, type RefObject } from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";

export const conversationMinWidth = 420;
export const fileDockMaxPercent = 60;
// Keep the existing resizable-panel hit area, including the space outside the 1px line.
export const dockResizeTarget = { coarse: 20, fine: 10 };
export const fileDockMinWidth = 320;

export function dockAvailableWidth(panel: HTMLElement) {
  return (panel.parentElement?.clientWidth ?? 0) - (panel.previousElementSibling?.clientWidth ?? 0);
}

export function resolveDockWidth(preferred: number, available: number) {
  if (available <= 0) return preferred;
  return Math.min(
    preferred,
    (available * fileDockMaxPercent) / 100,
    Math.max(0, available - conversationMinWidth),
  );
}

export interface ArtifactDockWidth {
  preferred: number;
  readAllocation: (panel: HTMLElement) => number | undefined;
  syncEntrance?: () => void;
}

function openingWidth(node: HTMLElement, { preferred, readAllocation }: ArtifactDockWidth) {
  const available = dockAvailableWidth(node);
  const percent = readAllocation(node);
  // Reversing a slide retains the column and its allocation, even if the
  // remembered preference would now fit in a larger viewport.
  return percent !== undefined && available > 0
    ? (percent * available) / 100
    : resolveDockWidth(preferred, available);
}

function hitsDockGrip(event: PointerEvent, separator: Element) {
  if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Node)) return false;
  if (separator.contains(event.target)) return true;
  if (!separator.parentElement?.contains(event.target)) return false;
  const rect = separator.getBoundingClientRect();
  const size = window.matchMedia?.("(pointer:coarse)").matches
    ? dockResizeTarget.coarse
    : dockResizeTarget.fine;
  return (
    rect.width > 0 &&
    event.clientY >= rect.top &&
    event.clientY <= rect.bottom &&
    Math.abs(event.clientX - (rect.x + rect.width / 2)) <= Math.max(size, rect.width) / 2
  );
}

function trackDockGrip(separator: HTMLElement) {
  let press: PointerEvent | undefined;
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  const remember = (event: PointerEvent) => {
    if (event.button !== 0 || (press?.defaultPrevented && press.pointerId !== event.pointerId))
      return;
    press = hitsDockGrip(event, separator) ? event : undefined;
  };
  const forget = (event: PointerEvent) => {
    if (press?.pointerId === event.pointerId) press = undefined;
  };
  window.addEventListener("pointerdown", remember, options);
  window.addEventListener("pointerup", forget, options);
  window.addEventListener("pointercancel", forget, options);
  window.addEventListener(
    "lostpointercapture",
    (event) => {
      if (event.target === separator) forget(event);
    },
    options,
  );
  window.addEventListener("blur", () => (press = undefined), { signal: listeners.signal });
  return () => {
    listeners.abort();
    if (!press?.defaultPrevented) return;
    const { pointerId, pointerType } = press;
    if (separator.hasPointerCapture?.(pointerId)) separator.releasePointerCapture(pointerId);
    // Disabling a separator only prevents new drags. Cancel the one the library
    // claimed while this column was open, committing its last valid position.
    separator.ownerDocument.dispatchEvent(
      new PointerEvent("pointercancel", { pointerId, pointerType }),
    );
  };
}

/** Sliding the reserved column also moves the separator and the conversation edge. */
export function useArtifactDockMotion(
  open: boolean,
  view: "files" | "alternate",
  width: RefObject<ArtifactDockWidth> | undefined,
  wasOpen: RefObject<boolean> | undefined,
  release: () => void,
) {
  const panelApi = useRef<PanelImperativeHandle>(null);
  const panel = useRef<HTMLDivElement>(null);
  const moving = useRef<Animation | null>(null);
  const offset = useRef<{ visible: number; expanded: number } | undefined>(undefined);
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
      if (!open) release();
      return;
    }

    // Keep content at the open width while only the reserved column moves.
    let size = open
      ? openingWidth(node, width.current)
      : (from?.expanded ?? node.getBoundingClientRect().width);
    const start = from?.visible ?? (open ? 0 : size);
    const frames = () => {
      const expanded = `${size}px`;
      return {
        "--artifact-slide-width": [expanded, expanded],
        maxWidth: [`${start}px`, open ? expanded : "0px"],
      };
    };
    const animation = node.animate(frames(), {
      duration: 260,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "both",
    });
    moving.current = animation;
    const group = node.parentElement;
    const syncEntrance = () => {
      if (moving.current !== animation) return;
      const next = openingWidth(node, width.current);
      if (Math.abs(next - size) < 0.02) return;
      // A new allocation can constrain the same column while it is moving.
      // Continue on the same timeline, clipping the shell to that allocation.
      size = next;
      (animation.effect as KeyframeEffect | null)?.setKeyframes(frames());
    };
    const stageResize =
      open && group && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(syncEntrance)
        : undefined;
    // The group can commit new flex percentages after our resize notification,
    // and its layout callback may coalesce a resize back to a reported layout.
    const allocationChange = open ? new MutationObserver(syncEntrance) : undefined;
    allocationChange?.observe(node, { attributes: true, attributeFilter: ["style"] });
    if (open) width.current.syncEntrance = syncEntrance;
    if (group) stageResize?.observe(group);
    const stopTrackingWidth = () => {
      stageResize?.disconnect();
      allocationChange?.disconnect();
      if (width.current.syncEntrance === syncEntrance) delete width.current.syncEntrance;
    };
    // The resize library snapshots its drag origin on document capture. Hand it the
    // visible size first so grabbing the moving handle does not jump to the end.
    const separator = node.previousElementSibling;
    let earlyDrag: AbortController | undefined;
    const grab = (event: PointerEvent) => {
      if (earlyDrag || !(separator instanceof HTMLElement) || !hitsDockGrip(event, separator))
        return;
      const start = node.getBoundingClientRect().width;
      if (start >= fileDockMinWidth) {
        panelApi.current?.resize(start);
        animation.finish();
        return;
      }

      // resize() clamps to the minimum. Applying that on pointerdown would move
      // the handle out from under the pointer before the library can hit-test it.
      animation.pause();
      earlyDrag = new AbortController();
      const options = { capture: true, signal: earlyDrag.signal };
      const end = (e: Event) => {
        if ("pointerId" in e && e.pointerId !== event.pointerId) return;
        earlyDrag?.abort();
        earlyDrag = undefined;
        if (moving.current === animation) animation.play();
      };
      const move = (e: PointerEvent) => {
        if (e.pointerId !== event.pointerId) return;
        if (!e.buttons) return end(e);
        // The library owns the gesture, but its layout snapshot still contains
        // the fully open size. Consume this move using the visible origin instead.
        e.preventDefault();
        const delta = event.clientX - e.clientX;
        if (moving.current === animation) {
          if (!delta) return;
          moving.current = null;
          window.removeEventListener("pointerdown", grab, true);
          stopTrackingWidth();
          animation.cancel();
        }
        const requested = Math.max(fileDockMinWidth, start + delta);
        width.current.preferred = resolveDockWidth(requested, dockAvailableWidth(node));
        panelApi.current?.resize(width.current.preferred);
      };
      separator.setPointerCapture?.(event.pointerId);
      window.addEventListener("pointermove", move, options);
      window.addEventListener("pointerup", end, options);
      window.addEventListener("pointercancel", end, options);
      window.addEventListener("lostpointercapture", end, options);
      window.addEventListener("blur", end, { signal: earlyDrag.signal });
    };
    if (open) window.addEventListener("pointerdown", grab, true);
    animation.onfinish = () => {
      if (moving.current !== animation) return;
      stopTrackingWidth();
      window.removeEventListener("pointerdown", grab, true);
      moving.current = null;
      if (open) animation.cancel();
      else release();
    };
    return () => {
      stopTrackingWidth();
      window.removeEventListener("pointerdown", grab, true);
      earlyDrag?.abort();
      // A toggle during travel starts at the current position.
      if (
        moving.current === animation &&
        node.isConnected &&
        (animation.playState === "running" || animation.playState === "paused")
      )
        offset.current = { visible: node.getBoundingClientRect().width, expanded: size };
      moving.current = null;
      animation.onfinish = null;
      animation.cancel();
    };
  }, [open, width, wasOpen, release]);

  useLayoutEffect(() => {
    const separator = panel.current?.previousElementSibling;
    if (open && width && separator instanceof HTMLElement) return trackDockGrip(separator);
    // Returning to the underlying files can retire this grip without closing the column.
  }, [open, view, width]);

  useLayoutEffect(() => {
    const node = panel.current;
    const separator = node?.previousElementSibling;
    const shell = node?.closest<HTMLElement>("[data-session-panel-shell]");
    if (!width || !shell || !separator || !node || typeof ResizeObserver === "undefined") return;

    // Mirror the actual layout before paint. The toolbar must not start a second transition.
    const observer = new ResizeObserver(([entry]) => {
      const pixels = entry.contentRect.width;
      const target = parseFloat(getComputedStyle(node).getPropertyValue("--artifact-slide-width"));
      // Only the visible travel counts. The right edge of the drag region stays
      // fixed before the toggle and native window controls, even while clipped.
      const space = target && shell.querySelector(".session-panel-toolbar-space");
      const reserved = space
        ? node.getBoundingClientRect().right - space.getBoundingClientRect().right
        : 0;
      const opacity = target
        ? Math.min(1, Math.max(0, pixels - reserved) / Math.max(1, (target - reserved) * 0.6))
        : 1;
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
  return { panel, panelApi };
}
