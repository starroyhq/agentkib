/** A nested scroll region owns a gesture it can consume or is set to contain. */
export function nestedScrollOwnsInput(
  target: EventTarget | null,
  viewport: HTMLElement,
  up: boolean,
) {
  for (
    let node = target instanceof Element ? target : null;
    node && node !== viewport;
    node = node.parentElement
  ) {
    if (!(node instanceof HTMLElement)) continue;
    const style = getComputedStyle(node);
    if (!/^(auto|scroll|overlay)$/.test(style.overflowY)) continue;
    const boundary =
      style.overscrollBehaviorY || style.overscrollBehavior?.trim().split(/\s+/).at(-1);
    if (boundary === "contain" || boundary === "none") return true;
    const max = node.scrollHeight - node.clientHeight;
    if (max > 0 && (up ? node.scrollTop > 0 : node.scrollTop < max)) return true;
  }
  return false;
}
