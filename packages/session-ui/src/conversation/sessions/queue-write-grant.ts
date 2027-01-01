import type { SessionAction, SessionQueue, WebClient } from "@agentkib/web-client";
import { isArchivedQueueItem } from "./archive-queue-model";
import type { QueueResumeIntent } from "./queue-pause-recovery";

type WriteFields = { queuedSubmissionId?: string; queuedSubmissionIds?: string[] };
type ReadBoundary = {
  client: WebClient;
  confirmQueue(
    sessionId: string,
    generation: number,
    started: number,
    queue: SessionQueue,
  ): object | undefined;
  queueCurrent(token: object | undefined): boolean;
  subscribe(listener: () => void): () => void;
};

export type QueueWriteGrant = {
  client: WebClient;
  sessionId: string;
  queue: SessionQueue;
  started: number;
  isCurrent(): boolean;
  subscribe(listener: () => void): () => void;
};

const needsQueueRead = (action: SessionAction) =>
  action.startsWith("queue-") && action !== "queue-add";

const requests = new WeakMap<
  WriteFields,
  { action: SessionAction; grant: QueueWriteGrant; resumeIntent: QueueResumeIntent }
>();

export function matchesQueueRead(queue: SessionQueue, sessionId: string) {
  return (
    !!queue &&
    (queue.sessionId === undefined || queue.sessionId === sessionId) &&
    Array.isArray(queue.data)
  );
}

export function queueWriteGrant(
  scope: ReadBoundary,
  sessionId: string,
  generation: number,
  started: number,
  signal: AbortSignal,
  queue: SessionQueue,
): QueueWriteGrant {
  const token =
    matchesQueueRead(queue, sessionId) && !signal.aborted
      ? scope.confirmQueue(sessionId, generation, started, queue)
      : undefined;
  return {
    client: scope.client,
    sessionId,
    queue,
    started,
    isCurrent: () => !signal.aborted && scope.queueCurrent(token),
    subscribe(listener) {
      const unsubscribe = scope.subscribe(listener);
      signal.addEventListener("abort", listener);
      return () => {
        signal.removeEventListener("abort", listener);
        unsubscribe();
      };
    },
  };
}

/** Keep the original read with the local request, including retries, outside its wire fields. */
export function bindQueueAction<T extends WriteFields>(
  action: SessionAction,
  grant: QueueWriteGrant | undefined,
  fields?: T,
  resumeIntent: QueueResumeIntent = "manual",
): T | WriteFields | undefined {
  if (!grant || !needsQueueRead(action)) return fields;
  const input = { ...fields };
  requests.set(input, { action, grant, resumeIntent });
  return input;
}

export function queueActionRead(fields: WriteFields) {
  return requests.get(fields)?.grant;
}

export function queueResumeIntent(fields: WriteFields) {
  return requests.get(fields)?.resumeIntent;
}

export function queueActionSubscription(fields: WriteFields) {
  return requests.get(fields)?.grant.subscribe;
}

export function isArchivedQueueDiscard(action: SessionAction, fields: WriteFields) {
  if (action !== "queue-delete") return false;
  return requests
    .get(fields)
    ?.grant.queue.data.some(
      (item) => item.archived === true && item.id === fields.queuedSubmissionId,
    );
}

export function queueWriteAllowed(
  action: SessionAction,
  fields: WriteFields,
  sessionId: string,
  client?: WebClient,
) {
  if (!needsQueueRead(action)) return true;
  const request = requests.get(fields);
  if (!request || request.action !== action) return false;
  const { grant } = request;
  if (
    grant.sessionId !== sessionId ||
    (client !== undefined && grant.client !== client) ||
    !grant.isCurrent() ||
    !matchesQueueRead(grant.queue, sessionId)
  )
    return false;
  if (action === "queue-pause" || action === "queue-resume" || action === "queue-start")
    return true;
  if (action === "queue-reorder") {
    const ids = fields.queuedSubmissionIds;
    return (
      !!ids?.length &&
      new Set(ids).size === ids.length &&
      ids.every((id) =>
        grant.queue.data.some(
          (item) => item.id === id && !item.archived && item.actions?.reorder?.available !== false,
        ),
      )
    );
  }
  const row = grant.queue.data.find((item) => item.id === fields.queuedSubmissionId);
  if (!row) return false;
  if (row.archived) return action === "queue-delete" && row.actions?.delete?.available === true;
  if (action === "queue-update")
    return !row.hasAttachments && row.actions?.update?.available !== false;
  if (action === "queue-delete") {
    return isArchivedQueueItem(row)
      ? row.actions?.delete?.available === true
      : row.actions?.delete?.available !== false;
  }
  return action === "queue-steer" && row.actions?.steer?.available !== false;
}
