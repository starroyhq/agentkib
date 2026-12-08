import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_REQUEST_PATH,
} from "@agentkib/runtime-protocol";
import { ApiError } from "./api-error";
import type { Access, Approval, Decision, Live, UserQuestionRequest, WebClient } from "./index";

/** The fields every decision sends with it; `answerRequestBody` in session-ui takes the same. */
export type InteractionReplyContext = {
  sessionId: string;
  bootId: string;
  expectedRevision: number;
};

/** A decision on one approval, or the answers to one question request, as its card showed it. */
export type InteractionReply =
  | { kind: "approve"; approval: Approval; decision: Decision }
  | { kind: "approve"; approval: Approval; nativeDecision: unknown }
  | {
      kind: "answer";
      question: UserQuestionRequest;
      /** The request body for the chosen answers: `answerRequestBody` from session-ui. */
      body: (context: InteractionReplyContext, requestId: string) => Record<string, unknown>;
    };

/** Where a control's identity stays until its outcome is known (the pending-control store). */
export interface InteractionReplyPending {
  /** Throws when the identity cannot be kept, or another control of the session is unsettled. */
  remember(entry: {
    requestId: string;
    sessionId: string;
    kind: "approve" | "answer" | "stop";
    interaction?: { requestId: string | number; turnId: string };
    runtimeBootId?: string;
  }): void;
  forget(requestId: string, status?: "accepted" | "not-dispatched"): void;
}

export type InteractionReplyResult =
  | { status: "accepted"; requestId: string }
  /** The request no longer waits as the card showed it, or the turn no longer runs; nothing was sent. */
  | { status: "gone"; stale?: "expired" | "handled-elsewhere" }
  /** This device may not decide it, or the Agent cannot take it from here; nothing was sent. */
  | { status: "refused"; reason: string }
  /** Nothing ran: the host refused it, or it could not be sent. `reason` is the code. */
  | { status: typeof REMOTE_CONTROL_OUTCOMES.notDispatched; reason: string }
  /** It may have run. It is never sent again; a kept identity lets the host's receipt settle it. */
  | { status: "unknown"; requestId: string; durable: boolean }
  | { status: "access-ended" };

type ControlCheck =
  | { status: "ready"; kind: "approve" | "answer" | "stop"; body: (requestId: string) => object }
  | Exclude<InteractionReplyResult, { status: "accepted" | "unknown" }>;

type NeedsDurableReceipt = (agent: string | undefined, executionMode?: string | null) => boolean;

/**
 * Sends one control for a session from outside its own view. Access and the session's state are
 * read again first, so `check` decides against the current revision; a control that leaves a
 * receipt keeps its identity before it is sent, and one whose outcome is unknown is never resent.
 */
async function controlFromOutside(
  client: WebClient,
  session: { id: string; agent: string },
  check: (access: Access, live: Live) => ControlCheck,
  needsDurableReceipt: NeedsDurableReceipt,
  pending?: InteractionReplyPending,
  interaction?: { requestId: string | number; turnId: string },
): Promise<InteractionReplyResult> {
  let access: Access;
  let live: Live;
  try {
    access = await client.access();
    if (access.status !== "approved") return { status: "access-ended" };
    live = await client.live(session.id);
  } catch (error) {
    if (error instanceof ApiError && error.code === REMOTE_ERROR_CODES.accessEnded)
      return { status: "access-ended" };
    return {
      status: REMOTE_CONTROL_OUTCOMES.notDispatched,
      reason: error instanceof ApiError ? error.code : REMOTE_ERROR_CODES.connectionFailed,
    };
  }
  const checked = check(access, live);
  if (checked.status !== "ready") return checked;
  const durable = needsDurableReceipt(session.agent, live.executionMode);
  const requestId = crypto.randomUUID();
  if (durable)
    try {
      if (!pending) throw new Error(REMOTE_ERROR_CODES.pendingStorageUnavailable);
      pending.remember({
        requestId,
        sessionId: session.id,
        kind: checked.kind,
        ...(interaction && { interaction, runtimeBootId: live.runtimeBootId }),
      });
    } catch {
      return {
        status: REMOTE_CONTROL_OUTCOMES.notDispatched,
        reason: REMOTE_ERROR_CODES.pendingStorageUnavailable,
      };
    }
  try {
    await client.request(REMOTE_REQUEST_PATH[checked.kind], checked.body(requestId));
  } catch (error) {
    if (error instanceof ApiError && error.code === REMOTE_ERROR_CODES.interactionExpired) {
      try {
        if (durable) pending?.forget(requestId, REMOTE_CONTROL_OUTCOMES.notDispatched);
      } catch {
        // Storage that cannot be written keeps the identity; its receipt settles it later.
      }
      return {
        status: "gone",
        stale:
          error.reason === REMOTE_ERROR_CODES.interactionHandledElsewhere
            ? "handled-elsewhere"
            : "expired",
      };
    }
    if (
      error instanceof ApiError &&
      error.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched
    ) {
      try {
        if (durable) pending?.forget(requestId, REMOTE_CONTROL_OUTCOMES.notDispatched);
      } catch {
        // Storage that cannot be written keeps the identity; its receipt settles it later.
      }
      return { status: REMOTE_CONTROL_OUTCOMES.notDispatched, reason: error.code };
    }
    if (error instanceof ApiError && error.code === REMOTE_ERROR_CODES.accessEnded)
      return { status: "access-ended" };
    return { status: "unknown", requestId, durable };
  }
  if (durable)
    try {
      pending?.forget(requestId, "accepted");
    } catch {
      // Kept identities are settled by their receipt.
    }
  return { status: "accepted", requestId };
}

export function replyToInteractionWithReceipts(
  client: WebClient,
  session: { id: string; agent: string },
  reply: InteractionReply,
  needsDurableReceipt: NeedsDurableReceipt,
  pending?: InteractionReplyPending,
): Promise<InteractionReplyResult> {
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  const { requestId, turnId } = reply.kind === "approve" ? reply.approval : reply.question;
  return controlFromOutside(
    client,
    session,
    (access, live) => {
      const device = access.device;
      const context = {
        sessionId: session.id,
        bootId: access.bootId,
        expectedRevision: live.revision,
      };
      if (reply.kind === "approve") {
        const { approval } = reply;
        if (!live.approvals.some((current) => same(current, approval))) return { status: "gone" };
        if (!access.experimentalEnabled || !device?.approve)
          return { status: "refused", reason: "approve_not_permitted" };
        if (!approval.supported) return { status: "refused", reason: "approval_unsupported" };
        if (
          "nativeDecision" in reply &&
          (!device.extendedApproval ||
            !approval.decisionOptions?.some((option) =>
              same(option.decision, reply.nativeDecision),
            ))
        )
          return { status: "refused", reason: REMOTE_ERROR_CODES.decisionUnavailable };
        return {
          status: "ready",
          kind: "approve",
          body: (requestId) => ({
            ...context,
            requestId,
            turnId: approval.turnId,
            approvalId: approval.requestId,
            ...("nativeDecision" in reply
              ? { nativeDecision: reply.nativeDecision }
              : { decision: reply.decision }),
          }),
        };
      }
      const { question } = reply;
      if (!live.questions?.some((current) => same(current, question))) return { status: "gone" };
      if (!access.experimentalEnabled || !device?.send)
        return { status: "refused", reason: "send_not_permitted" };
      if (!question.supported) return { status: "refused", reason: "question_unsupported" };
      return {
        status: "ready",
        kind: "answer",
        body: (requestId) => reply.body(context, requestId),
      };
    },
    needsDurableReceipt,
    pending,
    { requestId, turnId },
  );
}

export function stopSessionTurnWithReceipts(
  client: WebClient,
  session: { id: string; agent: string },
  needsDurableReceipt: NeedsDurableReceipt,
  pending?: InteractionReplyPending,
): Promise<InteractionReplyResult> {
  return controlFromOutside(
    client,
    session,
    (access, live) => {
      if (live.stopEnabled !== true || !live.turnId) return { status: "gone" };
      if (!access.experimentalEnabled || !access.device?.send)
        return { status: "refused", reason: "send_not_permitted" };
      const turnId = live.turnId;
      return {
        status: "ready",
        kind: "stop",
        body: (requestId) => ({
          sessionId: session.id,
          requestId,
          bootId: access.bootId,
          expectedRevision: live.revision,
          turnId,
        }),
      };
    },
    needsDurableReceipt,
    pending,
  );
}
