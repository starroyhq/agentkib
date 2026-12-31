import { useEffect } from "react";
import type { Access, Live, SessionQueue, SessionSchedule } from "@agentkib/web-client";
import { queueItemOutstanding } from "../../agents/session-queue";
import { nextQueueObservationOrder } from "./queue-read-order";
import type { QueueWriteGrant } from "./queue-write-grant";

export function observeQueueResume(
  requestId: string,
  access: Access,
  live: Live,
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
    turnId: live.turnId,
    queuedIds: new Set(queue?.data.filter(queueItemOutstanding).map(({ id }) => id)),
  };
}

export type QueueResumeObservation = ReturnType<typeof observeQueueResume>;

export function useQueueResumeFeedback({
  session,
  live,
  schedule,
  grant,
}: {
  session: {
    access?: Access | null;
    notice?: string;
    noticeSource?: string;
    queueResumeObservation?: QueueResumeObservation;
    clearQueueResumeNotice?: (observation: QueueResumeObservation) => void;
  };
  live?: Live;
  schedule?: SessionSchedule;
  grant?: QueueWriteGrant;
}) {
  const {
    access,
    notice,
    noticeSource,
    queueResumeObservation: observation,
    clearQueueResumeNotice,
  } = session;
  const sameAuthority = !!(
    observation &&
    access?.bootId === observation.hostBootId &&
    access?.device?.id === observation.deviceId &&
    live?.sessionId === observation.sessionId &&
    live.runtimeBootId === observation.runtimeBootId &&
    live.connectionGeneration === observation.connectionGeneration
  );
  const fresh =
    observation &&
    sameAuthority &&
    access?.status === "approved" &&
    access.device?.advancedControl === true &&
    access.device?.send === true &&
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
  const replaced = observation && live && access?.status === "approved" && !sameAuthority;
  const superseded =
    noticeSource === "queue-resume" &&
    notice === "notDispatched" &&
    (!!confirmedUnpaused || !!replaced);
  useEffect(() => {
    if (superseded && observation) clearQueueResumeNotice?.(observation);
  }, [superseded, observation, clearQueueResumeNotice]);
  return {
    superseded,
    waitingForOriginalTurn: !!(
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
