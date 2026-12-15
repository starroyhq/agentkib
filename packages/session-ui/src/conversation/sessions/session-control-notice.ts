import type { Access, ConversationSessionSummary, Live } from "@agentkib/web-client";
import {
  sessionDegradationEntry,
  type DegradedWriteRefusal,
} from "../../agents/session-degradation";
import type { ControlNotice, NotDispatchedReason } from "../../session-control";
import { capabilityAccessBinding } from "../../use-session-capabilities";
import { isSessionInputControl, type PendingControl } from "./pending-controls";

export type SessionControlNotice = {
  online: boolean;
  notice?: ControlNotice;
  reason?: NotDispatchedReason;
  source?: PendingControl["kind"];
  writeRefusals?: ReadonlyMap<string, SessionWriteRefusal>;
};

export type SessionWriteRefusal = {
  binding: string;
  agent: string;
  reason: DegradedWriteRefusal;
  runtime: string | undefined;
  revision: number;
};

function writeRefusalBinding(session: ConversationSessionSummary, access: Access | undefined) {
  return JSON.stringify([
    capabilityAccessBinding(access),
    access?.historySearchScope,
    access?.accountLogin?.accountId,
    access?.accountLogin?.bound,
    session.id,
    session.workspace_id,
    session.agent,
  ]);
}

export function recordSessionControlNotice(
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  live: Live | undefined,
  notice?: ControlNotice,
  reason?: NotDispatchedReason,
  source?: PendingControl["kind"],
) {
  const reasonForHold =
    current && notice === "notDispatched" && source && isSessionInputControl(source)
      ? sessionDegradationEntry(current.agent)?.holdRefusal(reason)
      : undefined;
  const refusal =
    current && reasonForHold
      ? {
          binding: writeRefusalBinding(current, access),
          agent: current.agent,
          reason: reasonForHold,
          runtime: live?.runtimeBootId,
          revision: live?.revision ?? -1,
        }
      : undefined;
  return (previous: SessionControlNotice): SessionControlNotice => {
    const feedback = {
      ...previous,
      notice,
      reason: notice === "notDispatched" ? reason : undefined,
      source: notice ? source : undefined,
    };
    return current && refusal
      ? { ...feedback, writeRefusals: new Map(previous.writeRefusals).set(current.id, refusal) }
      : feedback;
  };
}

export function currentSessionWriteRefusal(
  refusals: SessionControlNotice["writeRefusals"],
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
) {
  const refusal = current && refusals?.get(current.id);
  return refusal && current && refusal.binding === writeRefusalBinding(current, access)
    ? refusal
    : undefined;
}

export function releaseVerifiedWriteRefusal(
  previous: SessionControlNotice,
  live: Live | undefined,
) {
  const refusal = live && previous.writeRefusals?.get(live.sessionId);
  if (!live || !refusal || !sessionDegradationEntry(refusal.agent)?.clearsRefusal(live, refusal))
    return previous;
  const writeRefusals = new Map(previous.writeRefusals);
  writeRefusals.delete(live.sessionId);
  if (previous.notice === "notDispatched" && previous.reason === refusal.reason)
    return { online: previous.online, writeRefusals };
  return { ...previous, writeRefusals };
}

export type SessionNoticeSetter = (
  notice?: ControlNotice,
  reason?: NotDispatchedReason,
  source?: PendingControl["kind"],
) => void;
