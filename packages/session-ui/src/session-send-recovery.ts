import type {
  createSessionControl,
  NotDispatchedReason,
  OutcomeDraftItems,
} from "./session-control";
import type { SendDraftContext } from "./session-send-drafts";
import type { SourceSessionInputClaim } from "./session-continuation-drafts";
import {
  ApiError,
  matchesAcceptedSend,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  type Approval,
  type SessionActionResult,
  type ControlReceipt,
  sessionTurnInProgress,
  type Access,
  type Live,
  type LiveSessionAgent,
  type SessionActionBody,
  type SessionCapabilities,
  type SessionQueue,
} from "@agentkib/web-client";
import {
  readQueueAppendGrant,
  registeredSessionQueue,
  sessionQueueNeedsResume,
} from "./agents/session-queue";
import { sameModelSendOwner, sameModelSendState } from "./agents/session-turn-controls";
import { sameRetrySendSettings } from "./composer-model-draft";
import { readBeforeSend } from "./session-read-retry";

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

export type SendDraftRefusal =
  | "send-workspace-unverified"
  | "queue-text-only"
  | "paused-queue-text-only";

/** Read the queue only to explain whether a structured draft can be added manually. */
export async function explainRefusedStructuredSend({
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
  readQueue,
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
  readCapabilities: (agent: LiveSessionAgent, signal: AbortSignal) => Promise<SessionCapabilities>;
  readQueue: (agent: LiveSessionAgent, signal: AbortSignal) => Promise<SessionQueue>;
}): Promise<SendDraftRefusal | undefined> {
  if (!input.attachmentIds?.length && !input.historyReferences?.length) return;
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
  const idle = next.status === "idle";
  let held = idle && next.schedule?.paused === true;
  const panel = registeredSessionQueue(agent);
  if (idle && !held && panel?.serial) {
    // Serial host queues retain a pause even when live has no active turn or schedule.
    const queue = await readBeforeSend((signal) => readQueue(panel.agent, signal)).catch(
      () => undefined,
    );
    if (!queue || queue.sessionId !== next.sessionId || !currentRead()) return;
    held = sessionQueueNeedsResume(queue);
  }
  if (idle && !held) return;
  if ((!held && !sessionTurnInProgress(next.status)) || queueBlocked() || input.resourceIds?.length)
    return;
  const grant = await readQueueAppendGrant(agent, next, access, (provider) =>
    readBeforeSend((signal) => readCapabilities(provider, signal)).catch(() => undefined),
  );
  if (!grant || !currentRead() || queueBlocked()) return;
  const { queue, add } = grant;
  // Compatibility: Keep structured drafts when queue-add has only text support.
  const textOnly = held ? "paused-queue-text-only" : "queue-text-only";
  if (input.historyReferences?.length && !queue?.structuredInput) return textOnly;
  const acceptsAttachments = add.attachmentKinds
    ? add.attachmentKinds.image || add.attachmentKinds.files
    : queue?.structuredInput;
  if (input.attachmentIds?.length && !acceptsAttachments && !queue?.structuredInput)
    return textOnly;
}

export function matchesManagedClaudeApproval(previous: Live, next: Live, approval: Approval) {
  return (
    next.sessionId === previous.sessionId &&
    next.executionMode === "claude-managed" &&
    next.executionLocation === "agentkib" &&
    next.runtimeBootId === previous.runtimeBootId &&
    next.turnId === approval.turnId &&
    (next.status === "waiting-approval" || next.status === "waiting-input") &&
    (next.execution == null || next.execution.owner === "agentkib") &&
    !next.ownershipReason &&
    !next.reconciliation &&
    !next.cancelling &&
    next.approvals?.some((item) => JSON.stringify(item) === JSON.stringify(approval))
  );
}

/** Keep the observed revision from the click and anchor the preview at handoff. */
export async function sendAfterSteerTurn(
  control: ReturnType<typeof createSessionControl>,
  fields: Partial<SessionActionBody>,
  draftItems: OutcomeDraftItems | undefined,
  message: string,
  presentation: {
    take?: () => SendDraftContext;
    afterEventId?: string;
    continuationInput?: SourceSessionInputClaim;
  },
): Promise<(SessionActionResult & { sentAfterSteer: true }) | undefined> {
  const sent = await control("send", undefined, undefined, undefined, undefined, {
    continuationInput: presentation.continuationInput,
    attachmentIds: fields.attachmentIds,
    resourceIds: fields.resourceIds,
    resourceSelections: draftItems?.resourceSelections,
    draft: {
      message: message.trim() === fields.text ? message : (fields.text ?? ""),
      references: [...(draftItems?.historyReferences ?? [])],
      take: presentation.take,
      previewAnchor: { afterEventId: presentation.afterEventId },
      preserveText: false,
    },
  });
  return sent ? { accepted: true, sentAfterSteer: true } : undefined;
}

export function needsAttachmentUpload(reason: NotDispatchedReason | undefined) {
  return (
    reason === "attachment-unavailable" ||
    reason === "attachment-invalid" ||
    reason === "attachment-changed" ||
    reason === "invalid_attachment_image"
  );
}

export function assertAcceptedSend(
  result: unknown,
  requestId: string,
  sessionId: string,
  workspaceId: string | undefined,
  runtimeBootId: Live["runtimeBootId"],
) {
  if (!matchesAcceptedSend(result, { requestId, sessionId, workspaceId, runtimeBootId }))
    throw new ApiError(502, REMOTE_ERROR_CODES.outcomeUnknown, REMOTE_CONTROL_OUTCOMES.unknown);
}
