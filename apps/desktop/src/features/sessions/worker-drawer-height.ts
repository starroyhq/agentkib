export const WORKER_DRAWER_MIN_HEIGHT = 120;
export const WORKER_DRAWER_MIN_UPPER_LIST_HEIGHT = 180;
export const WORKER_DRAWER_DEFAULT_MIN_HEIGHT = 160;
export const WORKER_DRAWER_DEFAULT_MAX_HEIGHT = 360;
export const WORKER_DRAWER_DEFAULT_UNMEASURED_HEIGHT = 220;
export const WORKER_DRAWER_EMPTY_HEIGHT = 116;
export const WORKER_DRAWER_MAX_RATIO = 0.6;
export const WORKER_DRAWER_DEFAULT_RATIO = 0.36;
export const WORKER_DRAWER_KEYBOARD_STEP = 24;

export interface WorkerDrawerLayoutBounds {
  /** Inner height of `.session-directory` (`directoryElement.clientHeight`). */
  containerHeight: number;
  /**
   * Non-scrollable vertical footprint inside `.session-directory` outside the scrollable
   * `.session-directory-tree` viewport and the drawer itself: fixed toolbars/headers,
   * container padding, flex row gaps, and tree/drawer vertical margins.
   */
  nonScrollOverhead: number;
}

export const UNMEASURED_WORKER_DRAWER_LAYOUT: WorkerDrawerLayoutBounds = {
  containerHeight: 0,
  nonScrollOverhead: 0,
};

function parsePx(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function measureBoxHeight(element: HTMLElement): number {
  const rectHeight = element.getBoundingClientRect().height;
  if (rectHeight > 0) return rectHeight;
  if (element.offsetHeight > 0) return element.offsetHeight;
  return element.clientHeight;
}

/**
 * Measure `.session-directory` inner height and its real non-scrollable overhead so that the
 * scrollable `.session-directory-tree` viewport always keeps at least 180px of visible height.
 */
export function measureWorkerDrawerLayout(
  directoryElement: HTMLElement | null,
): WorkerDrawerLayoutBounds {
  if (!directoryElement) return UNMEASURED_WORKER_DRAWER_LAYOUT;
  const containerHeight = directoryElement.clientHeight;
  if (containerHeight <= 0) return UNMEASURED_WORKER_DRAWER_LAYOUT;

  const hasComputedStyle =
    typeof window !== "undefined" && typeof window.getComputedStyle === "function";
  const dirStyle = hasComputedStyle ? window.getComputedStyle(directoryElement) : null;
  let overhead = dirStyle ? parsePx(dirStyle.paddingTop) + parsePx(dirStyle.paddingBottom) : 0;
  const rowGap = dirStyle ? parsePx(dirStyle.rowGap) : 0;

  let flowChildCount = 0;
  let drawerPresent = false;
  for (const node of Array.from(directoryElement.children)) {
    if (!(node instanceof HTMLElement)) continue;
    const style = hasComputedStyle ? window.getComputedStyle(node) : null;
    if (
      style &&
      (style.display === "none" || style.position === "absolute" || style.position === "fixed")
    ) {
      continue;
    }
    flowChildCount += 1;
    const verticalMargins = style ? parsePx(style.marginTop) + parsePx(style.marginBottom) : 0;

    if (node.hasAttribute("data-worker-drawer")) {
      drawerPresent = true;
      overhead += verticalMargins;
      continue;
    }

    if (node.classList.contains("session-directory-tree")) {
      const verticalBorders = style
        ? parsePx(style.borderTopWidth) + parsePx(style.borderBottomWidth)
        : 0;
      overhead += verticalMargins + verticalBorders;
      continue;
    }

    overhead += measureBoxHeight(node) + verticalMargins;
  }

  const expectedFlowChildren = flowChildCount + (drawerPresent ? 0 : 1);
  if (rowGap > 0 && expectedFlowChildren > 1) {
    overhead += rowGap * (expectedFlowChildren - 1);
  }

  return {
    containerHeight,
    nonScrollOverhead: Math.max(0, Math.ceil(overhead)),
  };
}

/**
 * Normalize a persisted drawer height preference. Persistence enforces only the spec minimum
 * (`120px`); the upper bound is layout-dependent (`min(60% of directory, available - 180px)`)
 * and applied consistently at render, drag, and keyboard resize time without truncating
 * preferences saved in taller windows.
 */
export function normalizeSavedWorkerDrawerHeight(height: number): number | undefined {
  if (!Number.isFinite(height)) return undefined;
  return Math.max(WORKER_DRAWER_MIN_HEIGHT, Math.round(height));
}

export function workerDrawerHeightUpperBound(bounds: WorkerDrawerLayoutBounds): number {
  if (bounds.containerHeight <= 0) return Number.POSITIVE_INFINITY;
  const maxByRatio = Math.floor(bounds.containerHeight * WORKER_DRAWER_MAX_RATIO);
  const availableForSplit = Math.max(0, bounds.containerHeight - bounds.nonScrollOverhead);
  const maxByUpper = Math.max(
    WORKER_DRAWER_MIN_HEIGHT,
    availableForSplit - WORKER_DRAWER_MIN_UPPER_LIST_HEIGHT,
  );
  return Math.max(WORKER_DRAWER_MIN_HEIGHT, Math.min(maxByRatio, maxByUpper));
}

export function clampWorkerDrawerHeight(
  requested: number,
  bounds: WorkerDrawerLayoutBounds,
): number {
  const rounded = Math.round(requested);
  const upperBound = workerDrawerHeightUpperBound(bounds);
  return Math.max(WORKER_DRAWER_MIN_HEIGHT, Math.min(upperBound, rounded));
}

export function defaultWorkerDrawerHeight(bounds: WorkerDrawerLayoutBounds): number {
  if (bounds.containerHeight <= 0) return WORKER_DRAWER_DEFAULT_UNMEASURED_HEIGHT;
  const preferred = Math.round(bounds.containerHeight * WORKER_DRAWER_DEFAULT_RATIO);
  return clampWorkerDrawerHeight(
    Math.max(
      WORKER_DRAWER_DEFAULT_MIN_HEIGHT,
      Math.min(WORKER_DRAWER_DEFAULT_MAX_HEIGHT, preferred),
    ),
    bounds,
  );
}

/** Resolve the displayed expanded drawer height shared across render, drag, and keyboard paths. */
export function resolveWorkerDrawerHeight(
  savedHeight: number | undefined,
  bounds: WorkerDrawerLayoutBounds,
): number {
  return savedHeight !== undefined
    ? clampWorkerDrawerHeight(savedHeight, bounds)
    : defaultWorkerDrawerHeight(bounds);
}

/**
 * Resolve the displayed height during an active pointer drag under the current layout bounds.
 * Both render preview and release commit call this helper so they always share one baseline:
 * downward drags follow the pointer target (`startHeight + deltaY`), while upward or zero-net
 * drags never display shorter than the current resting baseline under relaxed bounds, preventing
 * a release-time jump when the upper bound grows mid-drag.
 */
export function resolveWorkerDrawerDragHeight({
  startHeight,
  deltaY,
  baselineAtCurrentBounds,
  bounds,
}: {
  startHeight: number;
  deltaY: number;
  baselineAtCurrentBounds: number;
  bounds: WorkerDrawerLayoutBounds;
}): number {
  const pointerRequested = Math.max(WORKER_DRAWER_MIN_HEIGHT, Math.round(startHeight + deltaY));
  const roundedDeltaY = Math.round(deltaY);
  const effectiveRequested =
    roundedDeltaY >= 0 ? Math.max(pointerRequested, baselineAtCurrentBounds) : pointerRequested;
  return clampWorkerDrawerHeight(effectiveRequested, bounds);
}

/**
 * Decide whether a pointer drag or keyboard step should persist a new height preference.
 * Both `startDisplayHeight` and `nextDisplayHeight` must be evaluated under the same current
 * layout bounds at commit time (`resolveWorkerDrawerHeight(savedHeight, releaseBounds)` for
 * normal drags, or the clamped takeover height for mid-animation drags), so mid-drag layout
 * changes (growing or shrinking headers, window resizes) are never mistaken for user intent.
 * A zero net displacement (`direction === "none"`) never commits, and an upward resize
 * intent never lowers an already taller saved preference.
 */
export function resolveWorkerDrawerResizeCommit({
  startDisplayHeight,
  nextDisplayHeight,
  savedHeight,
  direction,
}: {
  startDisplayHeight: number;
  nextDisplayHeight: number;
  savedHeight: number | undefined;
  direction?: "up" | "down" | "none";
}): number | undefined {
  if (direction === "none") return undefined;
  if (nextDisplayHeight === startDisplayHeight) return undefined;
  if (savedHeight !== undefined && nextDisplayHeight === savedHeight) return undefined;
  if (direction === "up" && nextDisplayHeight < startDisplayHeight) return undefined;
  if (direction === "down" && nextDisplayHeight > startDisplayHeight) return undefined;
  return nextDisplayHeight;
}
