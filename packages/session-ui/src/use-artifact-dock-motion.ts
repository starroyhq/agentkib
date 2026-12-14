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

/** Sliding the reserved column also moves the separator and the conversation edge. */
export function useArtifactDockMotion(
  open: boolean,
  preferredWidth: RefObject<number> | undefined,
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
    if (!preferredWidth) return;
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
      ? resolveDockWidth(preferredWidth.current, dockAvailableWidth(node))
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
    const stageResize =
      open && group && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (moving.current !== animation) return;
            const next = resolveDockWidth(preferredWidth.current, dockAvailableWidth(node));
            if (next === size) return;
            // Keep the timeline, but fit the shell and endpoint to the resized stage.
            size = next;
            (animation.effect as KeyframeEffect | null)?.setKeyframes(frames());
          })
        : undefined;
    if (group) stageResize?.observe(group);
    // The resize library snapshots its drag origin on document capture. Hand it the
    // visible size first so grabbing the moving handle does not jump to the end.
    const separator = node.previousElementSibling;
    let earlyDrag: AbortController | undefined;
    const grab = (event: PointerEvent) => {
      if (
        earlyDrag ||
        event.defaultPrevented ||
        event.button !== 0 ||
        !separator ||
        !(event.target instanceof Node)
      )
        return;
      if (!separator.contains(event.target)) {
        if (!node.parentElement?.contains(event.target)) return;
        const rect = separator.getBoundingClientRect();
        const size = window.matchMedia?.("(pointer:coarse)").matches
          ? dockResizeTarget.coarse
          : dockResizeTarget.fine;
        if (!rect.width || Math.abs(event.clientX - (rect.x + rect.width / 2)) > size / 2) return;
      }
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
          stageResize?.disconnect();
          animation.cancel();
        }
        const requested = Math.max(fileDockMinWidth, start + delta);
        preferredWidth.current = resolveDockWidth(requested, dockAvailableWidth(node));
        panelApi.current?.resize(preferredWidth.current);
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
      stageResize?.disconnect();
      window.removeEventListener("pointerdown", grab, true);
      moving.current = null;
      if (open) animation.cancel();
      else release();
    };
    return () => {
      stageResize?.disconnect();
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
  }, [open, preferredWidth, wasOpen, release]);

  useLayoutEffect(() => {
    const node = panel.current;
    const separator = node?.previousElementSibling;
    const shell = node?.closest<HTMLElement>("[data-session-panel-shell]");
    if (!preferredWidth || !shell || !separator || !node || typeof ResizeObserver === "undefined")
      return;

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
  }, [preferredWidth]);
  return { panel, panelApi };
}
