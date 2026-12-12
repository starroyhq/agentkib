const foldAnimationId = "sidebar-fold";
const pendingFrames = new WeakMap<HTMLElement, number>();

/** Animate a user-triggered fold without retaining hidden catalog rows. */
export function animateSidebarFold(element: HTMLElement | null, toggle: () => void) {
  if (!element?.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    toggle();
    return;
  }
  const from = element.getBoundingClientRect().height;
  const frame = pendingFrames.get(element);
  if (frame !== undefined) cancelAnimationFrame(frame);
  element
    .getAnimations()
    .find((animation) => animation.id === foldAnimationId)
    ?.cancel();
  toggle();
  pendingFrames.set(
    element,
    requestAnimationFrame(() => {
      pendingFrames.delete(element);
      if (!element.isConnected) return;
      const to = element.getBoundingClientRect().height;
      if (from === to) return;
      const animation = element.animate(
        [
          { height: `${from}px`, overflow: "clip" },
          { height: `${to}px`, overflow: "clip" },
        ],
        { duration: 180, easing: "cubic-bezier(0, 0, 0.2, 1)" },
      );
      animation.id = foldAnimationId;
    }),
  );
}
