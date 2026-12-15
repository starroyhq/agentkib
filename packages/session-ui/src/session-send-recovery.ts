import {
  ApiError,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  type ControlReceipt,
  sessionTurnInProgress,
  type Access,
  type Live,
  type LiveSessionAgent,
  type SessionActionBody,
  type SessionCapabilities,
} from "@agentkib/web-client";
import { readQueueAppendGrant } from "./agents/session-queue";
import { sameModelSendOwner, sameModelSendState } from "./agents/session-turn-controls";
import { sameRetrySendSettings } from "./composer-model-draft";

export type SendAcknowledgement = NonNullable<
  Extract<ControlReceipt, { found: true; sessionId: string }>["ack"]
>;

export function isHostQueuedSend(value: SendAcknowledgement | null | undefined): boolean {
  return (
    value?.accepted === true &&
    value.completed === false &&
    value.status === "queued" &&
    value.queuedSubmission?.status === "pending" &&
    !!value.queuedSubmission.id &&
    !!value.queuedSubmission.clientUserMessageId
  );
}

export function isUnexecutedStaleControl(error: unknown, hostAdmission: boolean) {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    error.code === REMOTE_ERROR_CODES.staleState &&
    error.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched &&
    (hostAdmission
      ? error.reason === REMOTE_ERROR_CODES.sendAdmissionUnsettled
      : error.reason === undefined ||
        error.reason === REMOTE_ERROR_CODES.staleState ||
        error.reason === REMOTE_ERROR_CODES.staleClaudeRevision)
  );
}

export async function readBeforeSend<T>(read: (signal: AbortSignal) => Promise<T>) {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
      abort.abort();
    }, 4000);
  });
  try {
    return await Promise.race([read(abort.signal), deadline]);
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status === 401 || error.status === 403 || error.code === "access_changed")
    )
      throw new ApiError(409, "session-state-unavailable", "not-dispatched");
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Choose the second action only while the first click's authority is still current. */
export async function recoverRefusedSend({
  sent,
  next,
  access,
  agent,
  revision,
  input,
  stillCurrent,
  observedLive,
  queueBlocked,
  readCapabilities,
}: {
  sent: Live;
  next: Live;
  access: Access;
  agent?: string;
  revision: number;
  input: Pick<SessionActionBody, "attachmentIds" | "historyReferences" | "resourceIds">;
  stillCurrent: () => boolean;
  observedLive: () => Live | undefined;
  queueBlocked: () => boolean;
  readCapabilities: (agent: LiveSessionAgent) => Promise<SessionCapabilities | undefined>;
}): Promise<"send" | "queue-add" | "queue-text-only" | undefined> {
  const sameOwnerAndSettings = (state: Live) =>
    sameModelSendOwner(sent, state) &&
    sameRetrySendSettings(sent, state) &&
    (!sent.queueAppendScope || sent.queueAppendScope === state.queueAppendScope) &&
    !state.ownershipReason &&
    !state.reason &&
    state.activity !== "compacting";
  const currentRead = () => {
    const streamed = observedLive();
    return (
      stillCurrent() &&
      (!streamed ||
        (sameOwnerAndSettings(streamed) &&
          streamed.revision <= next.revision &&
          (streamed.revision < next.revision || sameModelSendState(next, streamed))))
    );
  };
  if (
    !sent.runtimeBootId ||
    access.device?.send !== true ||
    !sameOwnerAndSettings(next) ||
    !Number.isSafeInteger(next.revision) ||
    next.revision < revision ||
    !currentRead()
  )
    return;
  const held = next.status === "idle" && next.schedule?.paused === true;
  if (next.status === "idle" && !held)
    return next.sendEnabled && !next.turnId && !next.approvals.length && !next.questions?.length
      ? "send"
      : undefined;
  if ((!held && !sessionTurnInProgress(next.status)) || queueBlocked() || input.resourceIds?.length)
    return;
  const grant = await readQueueAppendGrant(agent, next, access, readCapabilities);
  if (!grant || !currentRead() || queueBlocked()) return;
  const { queue, add, grants } = grant;
  // Compatibility: Keep structured drafts when queue-add has only text support.
  if (input.historyReferences?.length && !queue?.structuredInput) return "queue-text-only";
  const acceptsAttachments = add.attachmentKinds
    ? add.attachmentKinds.image || add.attachmentKinds.files
    : queue?.structuredInput;
  if (input.attachmentIds?.length && !acceptsAttachments && !queue?.structuredInput)
    return "queue-text-only";
  if (
    input.attachmentIds?.length &&
    (!acceptsAttachments || grants.features.attachments?.available !== true)
  )
    return;
  return "queue-add";
}
