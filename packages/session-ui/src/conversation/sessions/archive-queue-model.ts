import type { SessionQueueItem } from "@agentkib/web-client";

export type QueueItemWithArchive = SessionQueueItem & {
  /** Host-projected terminal archive flag (sole authoritative classifier for archived drafts). */
  archived?: boolean;
};

export type QueueItemVisualState =
  | "active"
  | "unverified-locked"
  | "unverified-removable"
  | "archived";

export type ArchiveDiscardAvailability = "ready" | "transient-disabled" | "unavailable";

export const ARCHIVE_INITIAL_VISIBLE_COUNT = 5;
export const ARCHIVE_PAGE_INCREMENT = 10;
export const CONFIRM_TRIGGER_SAFE_MARGIN_PX = 8;

export interface ViewportPoint {
  x: number;
  y: number;
}

export interface ViewportRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/** Sole authoritative archive predicate: only host `item.archived === true` counts as archived. */
export function isArchivedQueueItem(item: SessionQueueItem | undefined): boolean {
  return Boolean(item && (item as QueueItemWithArchive).archived === true);
}

export function partitionQueueItems(items: readonly SessionQueueItem[] | undefined): {
  activeItems: SessionQueueItem[];
  archivedItems: SessionQueueItem[];
} {
  const activeItems: SessionQueueItem[] = [];
  const archivedItems: SessionQueueItem[] = [];
  if (!items) return { activeItems, archivedItems };
  for (const item of items) {
    if (isArchivedQueueItem(item)) archivedItems.push(item);
    else activeItems.push(item);
  }
  return { activeItems, archivedItems };
}

/**
 * Classifies an archived item's discard availability into three disjoint states:
 * - `"unavailable"`: structural / host gate denies discard (renders neutral "Unavailable to discard").
 * - `"transient-disabled"`: structurally allowed, currently blocked by runtime transient
 *   (offline, missing write grant, busy, operation in flight, !controlReady, blocksOutcome, or syncing).
 * - `"ready"`: structurally allowed and real-time `enabled("delete")` is true.
 */
export function classifyArchivedDiscard(
  item: SessionQueueItem,
  gates: {
    deleteCapabilitySynced: boolean;
    deleteStructurallyPermitted: boolean;
    deleteRealtimeEnabled: boolean;
  },
): ArchiveDiscardAvailability {
  if (item.actions?.delete?.available !== true) return "unavailable";
  if (gates.deleteCapabilitySynced && !gates.deleteStructurallyPermitted) return "unavailable";
  return gates.deleteRealtimeEnabled ? "ready" : "transient-disabled";
}

/**
 * D-3 A classification for non-archived `status === "unknown"` items aligned with
 * `dsh-queue.tsx:429-441,574-590`:
 * - Explicit `delete.available === false` is always locked (remove button hidden).
 * - `locked` is always locked for `status === "unknown"`.
 * - Missing `delete` gate is locked on strict or automatic panels, and stays removable on
 *   non-strict non-automatic panels (e.g. serial recovery queues).
 * - Structural host capability denial (when synced) hides remove; runtime transients keep the
 *   item in `"unverified-removable"` with a solid disabled button and recompute upon recovery.
 */
export function classifyUnverifiedQueueItem(
  item: SessionQueueItem,
  gates: {
    locked: boolean;
    strictItemActions: boolean;
    automatic: boolean;
    deleteCapabilitySynced: boolean;
    deleteStructurallyPermitted: boolean;
    deleteRealtimeEnabled: boolean;
  },
): {
  state: "unverified-locked" | "unverified-removable";
  canRemove: boolean;
} {
  const itemDelete = item.actions?.delete?.available;
  const panelRemovable = gates.strictItemActions
    ? itemDelete === true
    : !gates.automatic || itemDelete === true;
  const structurallyRemovable =
    !gates.locked &&
    itemDelete !== false &&
    panelRemovable &&
    (!gates.deleteCapabilitySynced || gates.deleteStructurallyPermitted);
  if (!structurallyRemovable) {
    return { state: "unverified-locked", canRemove: false };
  }
  return {
    state: "unverified-removable",
    canRemove: gates.deleteRealtimeEnabled,
  };
}

export function archivedDisplayPreview(text: string | undefined): {
  trimmed: string;
  firstLine: string;
  expandable: boolean;
} {
  const trimmed = text?.trim() ?? "";
  if (!trimmed) return { trimmed: "", firstLine: "", expandable: false };
  const lines = trimmed.split(/\r?\n/);
  const firstLine = lines.find((line) => line.trim().length > 0)?.trim() ?? trimmed;
  const expandable = lines.length > 2 || trimmed.length > 120;
  return { trimmed, firstLine, expandable };
}

export function hasMeasuredGeometry(rect: ViewportRect | null | undefined): boolean {
  return Boolean(rect && (rect.width > 0 || rect.height > 0));
}

export function confirmRectIntersectsOrigin(
  rect: ViewportRect,
  origin: ViewportPoint | null,
  marginPx = CONFIRM_TRIGGER_SAFE_MARGIN_PX,
): boolean {
  if (!origin) return false;
  return (
    origin.x >= rect.left - marginPx &&
    origin.x <= rect.right + marginPx &&
    origin.y >= rect.top - marginPx &&
    origin.y <= rect.bottom + marginPx
  );
}

export function isWithinOriginTolerance(
  point: ViewportPoint,
  origin: ViewportPoint | null,
  marginPx = CONFIRM_TRIGGER_SAFE_MARGIN_PX,
): boolean {
  if (!origin) return false;
  return Math.hypot(point.x - origin.x, point.y - origin.y) <= marginPx;
}
