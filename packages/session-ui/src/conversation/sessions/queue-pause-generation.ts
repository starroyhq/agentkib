import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  Access,
  Live,
  SessionCapabilities,
  SessionQueue,
  SessionSchedule,
  LiveSessionAgent,
  WebClient,
} from "@agentkib/web-client";
import { queueItemOutstanding } from "../../agents/session-queue";
import {
  matchesQueueRead,
  queueActionRead,
  queueResumeIntent,
  queueWriteAllowed,
} from "./queue-write-grant";
import { queuePauseReason, type QueueResumeIntent } from "./queue-pause-recovery";
import { latestSessionSchedule, personStoppedQueue } from "./inline-queue-state";

type PauseObservation = {
  authority: string;
  ended: boolean;
  revision?: number;
  queueContent?: string;
};

type PauseGeneration = PauseObservation & { generation: number };

export function observeQueuePause(
  previous: PauseGeneration,
  next: PauseObservation,
): PauseGeneration {
  const sameAuthority = previous.authority === next.authority;
  const revision = next.ended ? undefined : (next.revision ?? previous.revision);
  const queueContent = next.ended ? undefined : (next.queueContent ?? previous.queueContent);
  const retired =
    !sameAuthority ||
    (!previous.ended && next.ended) ||
    (next.revision !== undefined &&
      previous.revision !== undefined &&
      next.revision !== previous.revision) ||
    (next.queueContent !== undefined &&
      previous.queueContent !== undefined &&
      next.queueContent !== previous.queueContent);
  return {
    authority: next.authority,
    ended: next.ended,
    revision: sameAuthority ? revision : next.revision,
    queueContent: sameAuthority ? queueContent : next.queueContent,
    generation: previous.generation + Number(retired),
  };
}

function pendingQueueContent(queue?: SessionQueue) {
  if (!queue) return undefined;
  return JSON.stringify([
    queue.sessionId,
    queue.paused ?? false,
    queue.requiresResume ?? false,
    queue.reason ?? null,
    queue.unconfirmedItemIds ?? [],
    queue.data
      .filter(queueItemOutstanding)
      .map((item) => [item.id, item.status, item.text, item.hasAttachments, item.attachmentIds]),
  ]);
}

export function useQueuePauseGeneration({
  sessionId,
  access,
  live,
  schedule,
  queue,
  personStopPausesQueue = false,
}: {
  sessionId: string;
  access?: Access | null;
  live?: Live;
  schedule?: SessionSchedule;
  /** Only a current, successful read may replace observed queue content. */
  queue?: SessionQueue;
  personStopPausesQueue?: boolean;
}) {
  const current = live?.sessionId === sessionId ? live : undefined;
  const authority = JSON.stringify([
    sessionId,
    access?.bootId,
    access?.device?.id,
    current?.runtimeBootId,
    current?.connectionGeneration,
  ]);
  const pause = queuePauseReason(sessionId, schedule, queue, personStopPausesQueue);
  const ended =
    (schedule !== undefined && pause !== "manual" && pause !== "restart") ||
    current?.status === "running" ||
    current?.turnId != null ||
    (queue !== undefined &&
      ((schedule?.paused !== true && queue.paused !== true && queue.requiresResume !== true) ||
        (!queue.data.some(queueItemOutstanding) &&
          schedule?.reason !== "scheduled-input-unconfirmed")));
  const revision = !ended && schedule?.paused ? schedule.revision : undefined;
  const queueContent = useMemo(() => pendingQueueContent(queue), [queue]);
  const [prior, setPrior] = useState<PauseGeneration>({
    authority,
    ended,
    revision,
    queueContent,
    generation: 0,
  });
  const next = observeQueuePause(prior, { authority, ended, revision, queueContent });
  if (
    next.authority !== prior.authority ||
    next.ended !== prior.ended ||
    next.revision !== prior.revision ||
    next.queueContent !== prior.queueContent
  ) {
    setPrior(next);
  }
  return next.generation;
}

/** An event retained across a rerender may only act on the pause it was shown for. */
export function useQueueResumeGrant(generation: number, available: boolean) {
  const grant = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    grant.current = available ? generation : undefined;
    return () => {
      grant.current = undefined;
    };
  }, [available, generation]);
  return grant;
}

/** The host request must keep the live revision under which the person clicked. */
function queueResumeEvidenceChanged(
  clicked: Live,
  current: Live | undefined,
  clickedCapabilities: SessionCapabilities | undefined,
  checkedCapabilities: SessionCapabilities | undefined,
  queue: SessionQueue | undefined,
  checkedQueue: SessionQueue | undefined,
  intent: QueueResumeIntent,
): boolean {
  const id = clicked.sessionId;
  const before = latestSessionSchedule(id, clicked, clickedCapabilities);
  const after = latestSessionSchedule(id, current, checkedCapabilities);
  return (
    current?.sessionId !== id ||
    current.revision !== clicked.revision ||
    current.runtimeBootId !== clicked.runtimeBootId ||
    current.connectionGeneration !== clicked.connectionGeneration ||
    queuePauseReason(id, before, queue, personStoppedQueue(id, clicked, clickedCapabilities)) !==
      intent ||
    queuePauseReason(
      id,
      after,
      checkedQueue,
      personStoppedQueue(id, current, checkedCapabilities),
    ) !== intent ||
    before?.revision !== after?.revision ||
    (checkedQueue !== queue && pendingQueueContent(checkedQueue) !== pendingQueueContent(queue))
  );
}

/** Verify the same pause and read grant after the capability preflight. */
export async function confirmQueueResume({
  client,
  agent,
  fields,
  clicked,
  live,
  capabilities,
  checked,
  stillCurrent,
  rejectRead,
}: {
  client: WebClient;
  agent: LiveSessionAgent | null | undefined;
  fields: Parameters<typeof queueActionRead>[0];
  clicked: Live;
  live: { current: Live | undefined };
  capabilities?: SessionCapabilities;
  checked?: SessionCapabilities;
  stillCurrent: () => boolean;
  rejectRead: (error: unknown) => void;
}) {
  const grant = queueActionRead(fields);
  const intent = queueResumeIntent(fields);
  if (!intent || !grant?.isCurrent() || !stillCurrent()) return false;
  let fresh = grant.queue;
  if (fresh.reason) {
    if (!agent) return false;
    try {
      // Compatibility: Recheck the same source when hosts can attest only through the queue read.
      fresh = await client.sessionQueue(grant.sessionId, agent);
      if (fresh?.sessionId !== grant.sessionId || !matchesQueueRead(fresh, grant.sessionId))
        return false;
    } catch (error) {
      if (stillCurrent()) rejectRead(error);
      return false;
    }
  }
  return (
    stillCurrent() &&
    queueWriteAllowed("queue-resume", fields, clicked.sessionId, client) &&
    !queueResumeEvidenceChanged(
      clicked,
      live.current,
      capabilities,
      checked,
      grant.queue,
      fresh,
      intent,
    )
  );
}

export function useComposerQueueResume({
  sessionId,
  access,
  live,
  capabilities,
  queue,
  shown,
  cooling,
  disabled,
  isQueueReadCurrent,
  runSessionAction,
}: {
  sessionId: string;
  access?: Access | null;
  live?: Live;
  capabilities?: SessionCapabilities;
  queue?: SessionQueue;
  shown: boolean;
  cooling: boolean;
  disabled: boolean;
  isQueueReadCurrent?: () => boolean;
  runSessionAction: (action: "queue-resume") => Promise<unknown>;
}) {
  const pauseGeneration = useQueuePauseGeneration({
    sessionId,
    access,
    live,
    queue,
    schedule: latestSessionSchedule(sessionId, live, capabilities),
    personStopPausesQueue: personStoppedQueue(sessionId, live, capabilities),
  });
  const [queueReload, setQueueReload] = useState(0);
  const [resumingQueue, setResumingQueue] = useState(false);
  const pending = useRef(false);
  const resumeActionDisabled = disabled || resumingQueue;
  const grant = useQueueResumeGrant(pauseGeneration, shown && !resumeActionDisabled && !cooling);
  async function resumeQueue() {
    if (grant.current !== pauseGeneration || pending.current || isQueueReadCurrent?.() === false)
      return;
    pending.current = true;
    setResumingQueue(true);
    try {
      if (await runSessionAction("queue-resume")) setQueueReload((value) => value + 1);
    } finally {
      pending.current = false;
      setResumingQueue(false);
    }
  }
  return { pauseGeneration, resumeActionDisabled, resumeQueue, resumingQueue, queueReload };
}
