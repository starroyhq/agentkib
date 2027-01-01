import { useCallback, useEffect, useSyncExternalStore } from "react";
import type {
  Access,
  ControlReceipt,
  Live,
  SessionQueue,
  SessionSchedule,
  WebClient,
} from "@agentkib/web-client";
import { queueItemOutstanding } from "../../agents/session-queue";
import type { PendingControl } from "./pending-controls";
import {
  isQueueResumeRefusal,
  queueResumeRefusal,
  type QueueResumeRefusalCode,
} from "./queue-pause-recovery";
import { nextQueueObservationOrder, revokeQueueReadEvidence } from "./queue-read-order";
import type { QueueWriteGrant } from "./queue-write-grant";

export function observeQueueResume(
  requestId: string,
  access: Access,
  live: Pick<
    Live,
    "sessionId" | "runtimeBootId" | "connectionGeneration" | "turnId" | "workspaceId"
  >,
  queue?: SessionQueue,
) {
  return {
    requestId,
    after: nextQueueObservationOrder(),
    sessionId: live.sessionId,
    hostBootId: access.bootId,
    deviceId: access.device?.id,
    runtimeBootId: live.runtimeBootId,
    connectionGeneration: live.connectionGeneration,
    workspaceId: live.workspaceId,
    turnId: live.turnId,
    queuedIds: new Set(queue?.data.filter(queueItemOutstanding).map(({ id }) => id)),
  };
}

export type QueueResumeObservation = ReturnType<typeof observeQueueResume>;

export type QueueResumeHold = {
  observation: QueueResumeObservation;
  reason: QueueResumeRefusalCode;
};

function createResumeHolds() {
  const holds = new Map<string, QueueResumeHold>();
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of listeners) listener();
  };
  return {
    get: (sessionId: string) => holds.get(sessionId),
    hold: (next: QueueResumeHold) => {
      const id = next.observation.sessionId;
      const current = holds.get(id);
      if (current && current.observation.after >= next.observation.after) return false;
      holds.set(id, next);
      publish();
      return true;
    },
    clear: (observation: QueueResumeObservation) => {
      if (holds.get(observation.sessionId)?.observation !== observation) return;
      holds.delete(observation.sessionId);
      publish();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const holdsByClient = new WeakMap<WebClient, ReturnType<typeof createResumeHolds>>();
function resumeHolds(client: WebClient) {
  const current = holdsByClient.get(client);
  if (current) return current;
  const next = createResumeHolds();
  holdsByClient.set(client, next);
  return next;
}

export function rememberQueueResumeHold(
  client: WebClient,
  observation: QueueResumeObservation | undefined,
  reason: string | undefined,
) {
  const category = queueResumeRefusal(reason);
  if (
    observation &&
    reason &&
    isQueueResumeRefusal(reason) &&
    (category === "authorization" || category === "quota" || category === "unconfirmed")
  ) {
    if (resumeHolds(client).hold({ observation, reason }))
      revokeQueueReadEvidence(client, observation.sessionId);
  }
}

export function recordQueueResumeReceipt(
  client: WebClient,
  entry: PendingControl,
  result: ControlReceipt,
  authority: { access?: Access; live?: Live },
) {
  if (
    entry.kind !== "queue-resume" ||
    !entry.sessionId ||
    !authority.access ||
    !result.found ||
    result.recovery !== undefined ||
    result.status !== "not-dispatched"
  )
    return;
  const reason = [result.ack?.reason, result.ack?.error].find(
    (value): value is QueueResumeRefusalCode => !!value && isQueueResumeRefusal(value),
  );
  if (!reason) return;
  const live = authority.live?.sessionId === entry.sessionId ? authority.live : undefined;
  if (live?.runtimeBootId && result.runtimeBootId && live.runtimeBootId !== result.runtimeBootId)
    return;
  const observation = observeQueueResume(entry.requestId, authority.access, {
    sessionId: entry.sessionId,
    runtimeBootId: entry.runtimeBootId ?? result.runtimeBootId ?? live?.runtimeBootId,
    workspaceId: entry.workspaceId ?? result.workspaceId ?? live?.workspaceId,
    connectionGeneration: live?.connectionGeneration,
  });
  // Queue authorization must be held before the unknown pending entry is settled.
  rememberQueueResumeHold(client, observation, reason);
  return { reason, observation };
}

export function useQueueResumeHolds(client: WebClient, selected: string) {
  const store = resumeHolds(client);
  const snapshot = useCallback(() => store.get(selected), [store, selected]);
  return {
    queueResumeHold: useSyncExternalStore(store.subscribe, snapshot, snapshot),
    clearResumeHold: store.clear,
    blocksQueueResume: (id: string, pending: readonly PendingControl[]) =>
      !!store.get(id) ||
      pending.some((entry) => entry.kind === "queue-resume" && entry.sessionId === id),
  };
}

function changedEvidence(before?: string | null, after?: string | null) {
  return before != null && after != null && before !== after;
}

export function useQueueResumeFeedback({
  session,
  live,
  schedule,
  grant,
}: {
  session: {
    client: WebClient;
    access?: Access | null;
    notice?: string;
    noticeReason?: string;
    noticeSource?: string;
    queueResumeObservation?: QueueResumeObservation;
    queueResumeHold?: QueueResumeHold;
    clearQueueResumeNotice?: (observation: QueueResumeObservation) => void;
  };
  live?: Live;
  schedule?: SessionSchedule;
  grant?: QueueWriteGrant;
}) {
  const {
    client,
    access,
    notice,
    noticeSource,
    noticeReason,
    queueResumeObservation: attempt,
    queueResumeHold: hold,
    clearQueueResumeNotice,
  } = session;
  const observation = hold?.observation ?? attempt;
  const sameSession = !!(observation && live?.sessionId === observation.sessionId);
  const replaced = !!(
    observation &&
    sameSession &&
    access?.status === "approved" &&
    (access.bootId !== observation.hostBootId ||
      access.device?.id !== observation.deviceId ||
      changedEvidence(observation.runtimeBootId, live?.runtimeBootId) ||
      changedEvidence(observation.connectionGeneration, live?.connectionGeneration) ||
      changedEvidence(observation.workspaceId, live?.workspaceId))
  );
  const fresh =
    observation &&
    sameSession &&
    access?.status === "approved" &&
    access.device?.advancedControl === true &&
    access.device?.send === true &&
    grant?.client === client &&
    grant?.sessionId === observation.sessionId &&
    grant.started > observation.after &&
    grant.isCurrent() &&
    grant.queue.sessionId === observation.sessionId
      ? grant.queue
      : undefined;
  const confirmedUnpaused =
    fresh &&
    live?.status !== "outcome-unknown" &&
    live?.state?.lease.reason !== "takeover-unconfirmed" &&
    schedule?.paused !== true &&
    !schedule?.requiresReconcile &&
    fresh.paused !== true &&
    fresh.requiresResume !== true &&
    !fresh.unconfirmedItemIds?.length &&
    !fresh.data.some((item) => !item.archived && item.status === "unknown");
  const noticeRefusal =
    noticeSource === "queue-resume" && notice === "notDispatched"
      ? queueResumeRefusal(noticeReason)
      : undefined;
  const safeRead =
    !!fresh &&
    live?.status !== "outcome-unknown" &&
    live?.state?.lease.reason !== "takeover-unconfirmed";
  const superseded =
    noticeSource === "queue-resume" &&
    notice === "notDispatched" &&
    (replaced || (noticeRefusal !== "stale" && !!confirmedUnpaused && attempt === observation));
  const holdCleared = !!hold && (!!confirmedUnpaused || (replaced && safeRead));
  useEffect(() => {
    if (holdCleared && hold) clearQueueResumeNotice?.(hold.observation);
    if (superseded && attempt && attempt !== hold?.observation) clearQueueResumeNotice?.(attempt);
  }, [superseded, attempt, holdCleared, hold, clearQueueResumeNotice]);
  return {
    superseded,
    refusal:
      hold && !holdCleared
        ? queueResumeRefusal(hold.reason)
        : superseded
          ? undefined
          : noticeRefusal,
    waitingForOriginalTurn: !!(
      !replaced &&
      !hold &&
      noticeSource === "queue-resume" &&
      notice === "accepted" &&
      observation?.turnId &&
      live?.turnId === observation.turnId &&
      (live.status === "running" ||
        live.status === "awaiting-approval" ||
        live.status === "waiting-input") &&
      confirmedUnpaused &&
      fresh.data.some((item) => observation.queuedIds.has(item.id) && queueItemOutstanding(item))
    ),
  };
}
