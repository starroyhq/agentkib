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

export interface WorkerDrawerDragState {
  startY: number;
  anchorY: number;
  anchorHeight: number;
  currentY: number;
  hasMoved: boolean;
  detachedBelowBaseline: boolean;
  animatedHeight?: number;
  lastUpperBound: number;
}

function clampAnimatedDragHeight(
  requested: number,
  floor: number,
  bounds: WorkerDrawerLayoutBounds,
): number {
  const upperBound = workerDrawerHeightUpperBound(bounds);
  const effectiveFloor = Math.min(floor, upperBound);
  return Math.max(effectiveFloor, Math.min(upperBound, requested));
}

function dragBaselineAtBounds(
  savedHeight: number | undefined,
  animatedHeight: number | undefined,
  bounds: WorkerDrawerLayoutBounds,
): number {
  return animatedHeight !== undefined
    ? clampAnimatedDragHeight(animatedHeight, 0, bounds)
    : resolveWorkerDrawerHeight(savedHeight, bounds);
}

export function createWorkerDrawerDragState({
  startY,
  savedHeight,
  animatedHeight,
  bounds,
}: {
  startY: number;
  savedHeight: number | undefined;
  animatedHeight?: number;
  bounds: WorkerDrawerLayoutBounds;
}): WorkerDrawerDragState {
  const startHeight = dragBaselineAtBounds(savedHeight, animatedHeight, bounds);
  return {
    startY,
    anchorY: startY,
    anchorHeight: startHeight,
    currentY: startY,
    hasMoved: false,
    detachedBelowBaseline: false,
    animatedHeight,
    lastUpperBound: workerDrawerHeightUpperBound(bounds),
  };
}

/**
 * Reconcile an active drag anchor when layout bounds change mid-drag (for example, a filter bar
 * appears or disappears, or the window resizes):
 * - Before any pointer movement (`!hasMoved`), re-anchor upward when a relaxed ceiling lets a
 *   taller saved preference expand (or track the new default height when no height is saved),
 *   while keeping the press anchor on downward ceiling tightening so small moves inside the
 *   clamped zone still preserve the saved height.
 * - After movement starts, only re-anchor upward if the pointer never detached below the baseline
 *   and was pushing at/above the previous ceiling when the ceiling relaxed. Once the user has
 *   detached below the baseline (e.g. pulled down before relaxation), keep the anchor fixed so
 *   dragging back across the press origin moves continuously 1:1 through every reachable pixel.
 */
export function reconcileWorkerDrawerDragBounds(
  drag: WorkerDrawerDragState,
  {
    savedHeight,
    bounds,
  }: {
    savedHeight: number | undefined;
    bounds: WorkerDrawerLayoutBounds;
  },
): WorkerDrawerDragState {
  const nextUpperBound = workerDrawerHeightUpperBound(bounds);
  const nextBaseline = dragBaselineAtBounds(savedHeight, drag.animatedHeight, bounds);

  if (!drag.hasMoved) {
    const nextAnchorHeight =
      nextBaseline > drag.anchorHeight || savedHeight === undefined
        ? nextBaseline
        : drag.anchorHeight;
    if (nextAnchorHeight === drag.anchorHeight && nextUpperBound === drag.lastUpperBound) {
      return drag;
    }
    return {
      ...drag,
      anchorHeight: nextAnchorHeight,
      lastUpperBound: nextUpperBound,
    };
  }

  const currentRequested = Math.round(drag.anchorHeight + (drag.anchorY - drag.currentY));
  if (
    !drag.detachedBelowBaseline &&
    nextBaseline > drag.anchorHeight &&
    currentRequested >= drag.lastUpperBound
  ) {
    return {
      ...drag,
      anchorY: drag.currentY,
      anchorHeight: nextBaseline,
      lastUpperBound: nextUpperBound,
    };
  }

  if (nextUpperBound === drag.lastUpperBound) return drag;
  return {
    ...drag,
    lastUpperBound: nextUpperBound,
  };
}

export function advanceWorkerDrawerDrag(
  drag: WorkerDrawerDragState,
  {
    clientY,
    savedHeight,
    bounds,
  }: {
    clientY: number;
    savedHeight: number | undefined;
    bounds: WorkerDrawerLayoutBounds;
  },
): WorkerDrawerDragState {
  const reconciled = reconcileWorkerDrawerDragBounds(drag, { savedHeight, bounds });
  if (!reconciled.hasMoved && Math.abs(reconciled.startY - clientY) < 1) {
    return reconciled;
  }
  const baseline = dragBaselineAtBounds(savedHeight, reconciled.animatedHeight, bounds);
  const requested = reconciled.anchorHeight + (reconciled.anchorY - clientY);
  return {
    ...reconciled,
    currentY: clientY,
    hasMoved: true,
    detachedBelowBaseline: reconciled.detachedBelowBaseline || requested < baseline,
  };
}

/**
 * Resolve the displayed height during an active pointer drag under the current layout bounds.
 * Both render preview and release commit evaluate the exact same continuous 1:1 anchor formula
 * (`anchorHeight + (anchorY - currentY)` clamped to current bounds), guaranteeing no step jump
 * when crossing the press origin after a mid-drag ceiling change or when taking over an early
 * `< 120px` expand animation.
 */
export function resolveWorkerDrawerDragHeight(
  drag: WorkerDrawerDragState,
  {
    savedHeight,
    bounds,
  }: {
    savedHeight: number | undefined;
    bounds: WorkerDrawerLayoutBounds;
  },
): number {
  const reconciled = reconcileWorkerDrawerDragBounds(drag, { savedHeight, bounds });
  if (reconciled.animatedHeight !== undefined) {
    if (!reconciled.hasMoved) {
      return clampAnimatedDragHeight(reconciled.anchorHeight, 0, bounds);
    }
    const dragFloor = Math.min(WORKER_DRAWER_MIN_HEIGHT, reconciled.anchorHeight);
    return clampAnimatedDragHeight(
      reconciled.anchorHeight + (reconciled.anchorY - reconciled.currentY),
      dragFloor,
      bounds,
    );
  }
  return clampWorkerDrawerHeight(
    reconciled.anchorHeight + (reconciled.anchorY - reconciled.currentY),
    bounds,
  );
}

/**
 * Decide whether a pointer drag or keyboard step should persist a new height preference.
 * Both `startDisplayHeight` and `nextDisplayHeight` must be evaluated under the same current
 * layout bounds at commit time (`resolveWorkerDrawerHeight(savedHeight, releaseBounds)` for
 * normal drags, or the clamped takeover height for mid-animation drags), so mid-drag layout
 * changes (growing or shrinking headers, window resizes) are never mistaken for user intent.
 * A zero net displacement (`direction === "none"`) never commits, and an upward-only drag
 * never lowers an already taller saved preference.
 */
export function resolveWorkerDrawerResizeCommit({
  startDisplayHeight,
  nextDisplayHeight,
  savedHeight,
  direction,
  allowAdjustedDownward = false,
}: {
  startDisplayHeight: number;
  nextDisplayHeight: number;
  savedHeight: number | undefined;
  direction?: "up" | "down" | "none";
  /**
   * True when the pointer detached below the baseline before a mid-drag ceiling relaxation and
   * then adjusted smoothly into the newly available range below `startDisplayHeight`.
   */
  allowAdjustedDownward?: boolean;
}): number | undefined {
  if (direction === "none") return undefined;
  if (nextDisplayHeight === startDisplayHeight) return undefined;
  if (savedHeight !== undefined && nextDisplayHeight === savedHeight) return undefined;
  if (direction === "up" && nextDisplayHeight < startDisplayHeight && !allowAdjustedDownward) {
    return undefined;
  }
  if (direction === "down" && nextDisplayHeight > startDisplayHeight) return undefined;
  return nextDisplayHeight;
}
