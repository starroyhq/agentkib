import { useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { pinnedSessionsFirst, type SessionVisibility } from "@agentkib/session-catalog";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { groupSessions, sortSessions } from "./session-catalog";
import {
  normalizeDirectoryOrder,
  normalizeSessionDirectoryOrder,
  useSessionViewStore,
} from "./session-view-store";

/** `workspaceId` names a directory group (see `SessionGroup.id`). */
type SessionDragEntry = { kind: "session"; workspaceId: string; sessionId: string };
type DirectoryDragEntry = { kind: "workspace"; workspaceId: string } | SessionDragEntry;

function moveRelative<T>(
  items: T[],
  sourceId: string,
  targetId: string,
  after: boolean,
  getId: (item: T) => string,
) {
  const sourceIndex = items.findIndex((item) => getId(item) === sourceId);
  const targetIndex = items.findIndex((item) => getId(item) === targetId);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return items;
  const next = [...items];
  const [source] = next.splice(sourceIndex, 1);
  const targetIndexAfterRemoval = next.findIndex((item) => getId(item) === targetId);
  next.splice(targetIndexAfterRemoval + Number(after), 0, source);
  return next;
}

export function sessionOrder(sessions: ConversationSessionSummary[], ids: string[]) {
  const positions = new Map(ids.map((id, index) => [id, index]));
  const ordered = [...sessions].sort((left, right) => {
    const leftPosition = positions.get(left.id);
    const rightPosition = positions.get(right.id);
    if (leftPosition === undefined) return rightPosition === undefined ? 0 : -1;
    if (rightPosition === undefined) return 1;
    return leftPosition - rightPosition;
  });
  return pinnedSessionsFirst(ordered);
}

/**
 * Keep full catalog ordering while dragging a filtered directory. Order and collapse state are
 * keyed by group: a repository's checkouts share one group, named by its main checkout.
 */
export function useSessionDirectoryOrder(hub: {
  sessions: ConversationSessionSummary[];
  filtered: ConversationSessionSummary[];
  workspaces: WorkspaceSummary[];
  visibility?: SessionVisibility;
}) {
  const view = useSessionViewStore(
    useShallow((state) => ({
      workspaceOrder: state.workspaceOrder,
      sessionOrder: state.sessionOrder,
      setWorkspaceOrder: state.setWorkspaceOrder,
      setSessionOrder: state.setSessionOrder,
    })),
  );
  const draggedEntry = useRef<DirectoryDragEntry | null>(null);
  const [draggingId, setDraggingId] = useState<string>();
  const [dropTargetId, setDropTargetId] = useState<string>();
  const [dropAfter, setDropAfter] = useState(false);
  const groups = groupSessions(hub.filtered, hub.workspaces, hub.visibility);
  const allGroups = groupSessions(hub.sessions, hub.workspaces, hub.visibility);
  // Saved positions of workspaces without sessions survive until they reappear.
  const orderIds = [
    ...new Set([...hub.workspaces.map((workspace) => workspace.id), ...allGroups.map((g) => g.id)]),
  ];
  const completeWorkspaceOrder = normalizeDirectoryOrder(view.workspaceOrder, orderIds);
  const groupHost = (id: string) =>
    (allGroups.find((group) => group.id === id) ?? groups.find((group) => group.id === id))
      ?.workspace.remote?.host_id ?? "local";
  const workspacePositions = new Map(completeWorkspaceOrder.map((id, index) => [id, index]));
  const orderGroups = (entries: typeof groups) =>
    [...entries].sort((left, right) => {
      const leftHost = left.workspace.remote?.host_id ?? "";
      const rightHost = right.workspace.remote?.host_id ?? "";
      const hostOrder = leftHost.localeCompare(rightHost);
      if (hostOrder !== 0) return hostOrder;
      const leftPosition = workspacePositions.get(left.id);
      const rightPosition = workspacePositions.get(right.id);
      if (leftPosition === undefined) return rightPosition === undefined ? 0 : 1;
      if (rightPosition === undefined) return -1;
      return leftPosition - rightPosition;
    });
  const orderedGroups = orderGroups(groups);
  const pins = new Set(hub.sessions.filter(({ pinned }) => pinned === true).map(({ id }) => id));
  const samePinStatus = (source: string, target: string) => pins.has(source) === pins.has(target);
  const startDrag = (event: DragEvent, entry: DirectoryDragEntry, draggingKey: string) => {
    draggedEntry.current = entry;
    setDraggingId(draggingKey);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", draggingKey);
  };
  const finishDrag = () => {
    draggedEntry.current = null;
    setDraggingId(undefined);
    setDropTargetId(undefined);
    setDropAfter(false);
  };
  const allowDrop = (event: DragEvent, target: DirectoryDragEntry, visibleIds?: string[]) => {
    const source = draggedEntry.current;
    if (!source || source.kind !== target.kind) return;
    if (
      target.kind === "session" &&
      source.kind === "session" &&
      (source.workspaceId !== target.workspaceId ||
        !visibleIds?.includes(source.sessionId) ||
        !samePinStatus(source.sessionId, target.sessionId))
    )
      return;
    if (
      target.kind === "workspace" &&
      groupHost(source.workspaceId) !== groupHost(target.workspaceId)
    )
      return;
    const sourceId = source.kind === "workspace" ? source.workspaceId : source.sessionId;
    const targetId = target.kind === "workspace" ? target.workspaceId : target.sessionId;
    if (sourceId === targetId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropTargetId(targetId);
    setDropAfter(
      event.clientY >=
        event.currentTarget.getBoundingClientRect().top +
          event.currentTarget.getBoundingClientRect().height / 2,
    );
  };
  const moveSession = (
    { workspaceId, sessionId }: SessionDragEntry,
    targetId: string,
    after: boolean,
    visibleIds: string[],
  ) => {
    const from = visibleIds.indexOf(sessionId);
    const target = visibleIds.indexOf(targetId);
    if (from < 0 || target < 0 || from === target || !samePinStatus(sessionId, targetId)) return;
    // Filtered rows can separate visible neighbors. A no-op must not lock in the full order.
    if (from === target + (after ? 1 : -1)) return;

    const group = allGroups.find((item) => item.id === workspaceId);
    if (!group) return;
    const completeOrder = normalizeSessionDirectoryOrder(
      view.sessionOrder[workspaceId] ?? [],
      sortSessions(group.sessions).map((session) => session.id),
    );
    view.setSessionOrder(
      workspaceId,
      moveRelative(completeOrder, sessionId, targetId, after, (id) => id),
    );
  };
  const dropBefore = (event: DragEvent, target: DirectoryDragEntry, visibleIds?: string[]) => {
    const source = draggedEntry.current;
    if (!source || source.kind !== target.kind) return;
    event.preventDefault();
    event.stopPropagation();
    if (source.kind === "workspace" && target.kind === "workspace") {
      if (groupHost(source.workspaceId) !== groupHost(target.workspaceId)) {
        finishDrag();
        return;
      }
      view.setWorkspaceOrder(
        moveRelative(
          completeWorkspaceOrder,
          source.workspaceId,
          target.workspaceId,
          dropAfter,
          (id) => id,
        ),
      );
    } else if (
      source.kind === "session" &&
      target.kind === "session" &&
      source.workspaceId === target.workspaceId &&
      visibleIds
    ) {
      moveSession(source, target.sessionId, dropAfter, visibleIds);
    }
    finishDrag();
  };
  const moveByKeyboard = (
    event: KeyboardEvent<HTMLButtonElement>,
    target: DirectoryDragEntry,
    visibleIds?: string[],
  ) => {
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    const after = event.key === "ArrowDown";

    if (target.kind === "workspace") {
      const hostId = groupHost(target.workspaceId);
      const siblings = orderedGroups
        .filter((group) => (group.workspace.remote?.host_id ?? "local") === hostId)
        .map((group) => group.id);
      const index = siblings.indexOf(target.workspaceId);
      const neighbor = siblings[index + (after ? 1 : -1)];
      if (!neighbor) return;
      view.setWorkspaceOrder(
        moveRelative(completeWorkspaceOrder, target.workspaceId, neighbor, after, (id) => id),
      );
      return;
    }

    if (!visibleIds) return;
    const index = visibleIds.indexOf(target.sessionId);
    const neighbor = index >= 0 ? visibleIds[index + (after ? 1 : -1)] : undefined;
    if (neighbor) moveSession(target, neighbor, after, visibleIds);
  };
  return {
    groups,
    allGroups,
    orderGroups,
    orderedGroups,
    draggingId,
    dropTargetId,
    dropAfter,
    startDrag,
    finishDrag,
    allowDrop,
    dropBefore,
    moveByKeyboard,
  };
}
