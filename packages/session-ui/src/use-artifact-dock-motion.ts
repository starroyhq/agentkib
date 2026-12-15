import { useContext, useLayoutEffect, useRef, type RefObject } from "react";
import { ActivityDockContext } from "./session-activity-dock";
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

interface DockEntrance {
  pause: () => void;
  resume: () => void;
  takeOver: () => void;
}

interface DockPress {
  event: PointerEvent;
  room: number;
  startWidth: number;
  lastX: number;
  owned: boolean;
  entrance?: DockEntrance;
  lastWidth?: number;
}

function trackDockGrip(
  node: HTMLElement,
  separator: HTMLElement,
  width: ArtifactDockWidth,
  panelApi: RefObject<PanelImperativeHandle | null>,
  activeEntrance: RefObject<DockEntrance | undefined>,
) {
  const group = node.parentElement!;
  const readWidth = (room: number) => {
    const percent = width.readAllocation(node);
    return percent === undefined ? node.getBoundingClientRect().width : (percent * room) / 100;
  };
  let press: DockPress | undefined;
  let keyResize: { event: KeyboardEvent; room: number; start: number } | undefined;

  const claimPress = () => {
    if (
      press &&
      !press.owned &&
      press.event.defaultPrevented &&
      separator.dataset.separator === "active"
    ) {
      // Let the library resolve the hit region, including input changes and
      // overlapping resize groups. Only a claimed separator owns the pointer.
      press.owned = true;
      press.entrance = activeEntrance.current;
      if (press.entrance) {
        press.startWidth = node.getBoundingClientRect().width;
        press.entrance.pause();
      }
    }
    return press?.owned ? press : undefined;
  };
  const rememberWidth = (start: number, end: number | undefined) => {
    // The layout engine rounds percentages on each conversion to pixels.
    if (end !== undefined && Math.abs(end - start) >= 0.02) width.preferred = end;
  };
  const finish = (cancel: boolean) => {
    const active = claimPress();
    press = undefined;
    if (!active) return;
    if (active.lastX !== active.event.clientX) rememberWidth(active.startWidth, active.lastWidth);
    active.entrance?.resume();
    if (!cancel) return;
    const { pointerId, pointerType } = active.event;
    if (separator.hasPointerCapture?.(pointerId)) separator.releasePointerCapture(pointerId);
    separator.ownerDocument.dispatchEvent(
      new PointerEvent("pointercancel", { pointerId, pointerType }),
    );
  };
  const currentPress = (event: PointerEvent) => {
    const active = claimPress();
    if (
      !active ||
      active.event.pointerId !== event.pointerId ||
      active.event.pointerType !== event.pointerType
    )
      return;
    if (active.room !== dockAvailableWidth(node)) {
      // Keep the last pixel width sampled before the coordinate system changed.
      finish(true);
      return;
    }
    return active;
  };
  const listeners = new AbortController();
  const bubble = { signal: listeners.signal };
  const capture = { ...bubble, capture: true };
  const rememberPress = (event: PointerEvent) => {
    if (event.defaultPrevented || (event.pointerType === "mouse" && event.button !== 0)) return;
    if (claimPress()) return;
    const room = dockAvailableWidth(node);
    press =
      room > 0
        ? { event, room, startWidth: readWidth(room), lastX: event.clientX, owned: false }
        : undefined;
  };
  const moveEntrance = (event: PointerEvent) => {
    const active = currentPress(event);
    if (!active) return;
    if (!event.buttons) {
      finish(true);
      return;
    }
    if (!active.entrance) return;
    // The native drag originated at the logical width, before entrance clipping.
    // For a grip acquired during entrance, follow movement from the visible edge.
    event.preventDefault();
    if (event.clientX === active.lastX) return;
    if (active.lastWidth === undefined) {
      separator.setPointerCapture?.(event.pointerId);
      active.entrance.takeOver();
    }
    active.lastX = event.clientX;
    panelApi.current?.resize(
      resolveDockWidth(
        Math.max(fileDockMinWidth, active.startWidth + active.event.clientX - event.clientX),
        active.room,
      ),
    );
    active.lastWidth = readWidth(active.room);
  };
  const recordMove = (event: PointerEvent) => {
    const active = currentPress(event);
    if (
      !active ||
      active.entrance ||
      event.defaultPrevented ||
      !event.buttons ||
      event.clientX === active.lastX
    )
      return;
    active.lastX = event.clientX;
    active.lastWidth = readWidth(active.room);
  };
  const checkRoom = () => {
    if (press && press.room !== dockAvailableWidth(node)) finish(true);
  };
  const endPress = (event: PointerEvent) => {
    if (press?.event.pointerId === event.pointerId && press.event.pointerType === event.pointerType)
      finish(false);
  };
  const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(checkRoom) : undefined;
  resize?.observe(group);
  const acquisition = new MutationObserver(() => {
    if (press?.owned && separator.dataset.separator !== "active") finish(false);
    else claimPress();
  });
  acquisition.observe(separator, { attributes: true, attributeFilter: ["data-separator"] });
  window.addEventListener("pointerdown", rememberPress, capture);
  window.addEventListener("pointerdown", claimPress, bubble);
  window.addEventListener("pointermove", moveEntrance, capture);
  window.addEventListener("pointermove", recordMove, bubble);
  window.addEventListener("pointerup", endPress, capture);
  window.addEventListener("pointercancel", endPress, capture);
  window.addEventListener(
    "lostpointercapture",
    (event) => {
      if (event.target === separator) endPress(event);
    },
    capture,
  );
  window.addEventListener("resize", checkRoom, bubble);
  window.addEventListener("blur", () => finish(true), bubble);
  window.addEventListener(
    "keydown",
    (event) => {
      claimPress();
      if (
        event.target !== separator ||
        event.defaultPrevented ||
        !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
      )
        return;
      finish(true);
      const room = dockAvailableWidth(node);
      if (room > 0) keyResize = { event, room, start: readWidth(room) };
    },
    capture,
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (keyResize?.event !== event) return;
      const { start, room } = keyResize;
      keyResize = undefined;
      if (event.defaultPrevented && room === dockAvailableWidth(node))
        rememberWidth(start, readWidth(room));
    },
    bubble,
  );
  return () => {
    listeners.abort();
    resize?.disconnect();
    acquisition.disconnect();
    finish(true);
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
  const reserve = useContext(ActivityDockContext)?.reserve;
  const panelApi = useRef<PanelImperativeHandle>(null);
  const panel = useRef<HTMLDivElement>(null);
  const moving = useRef<Animation | null>(null);
  const activeEntrance = useRef<DockEntrance | undefined>(undefined);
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
    const reserveWidth = () => {
      const available = dockAvailableWidth(node);
      if (open && available > 0) reserve?.(available, size, animation);
    };
    reserveWidth();
    const syncEntrance = () => {
      if (moving.current !== animation) return;
      const next = openingWidth(node, width.current);
      if (Math.abs(next - size) < 0.02) return reserveWidth();
      // A new allocation can constrain the same column while it is moving.
      // Continue on the same timeline, clipping the shell to that allocation.
      size = next;
      reserveWidth();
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
    const entrance: DockEntrance = {
      pause: () => {
        if (moving.current !== animation) return;
        const frame = animation.currentTime;
        animation.pause();
        // WAAPI can defer the pause until the next frame. Keep the grip and
        // its measured start width on the same frame while the pointer rests.
        if (frame != null) animation.currentTime = frame;
      },
      resume: () => {
        if (moving.current === animation) animation.play();
      },
      takeOver: () => {
        if (moving.current !== animation) return;
        moving.current = null;
        stopTrackingWidth();
        animation.cancel();
        activeEntrance.current = undefined;
      },
    };
    if (open) activeEntrance.current = entrance;
    animation.onfinish = () => {
      if (moving.current !== animation) return;
      stopTrackingWidth();
      if (activeEntrance.current === entrance) activeEntrance.current = undefined;
      moving.current = null;
      if (open) animation.cancel();
      else release();
    };
    return () => {
      stopTrackingWidth();
      if (activeEntrance.current === entrance) activeEntrance.current = undefined;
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
  }, [open, width, wasOpen, release, reserve]);

  useLayoutEffect(() => {
    const node = panel.current;
    const separator = node?.previousElementSibling;
    if (open && width && node && separator instanceof HTMLElement)
      return trackDockGrip(node, separator, width.current, panelApi, activeEntrance);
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
