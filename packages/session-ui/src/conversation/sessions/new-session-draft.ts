import { useEffect, type RefObject } from "react";
import type { NewSessionDraft } from "../../new-session-draft";
import { newSessionAgentOf } from "../../agents/session-creation";
import type { NewSessionAgent } from "../../new-session";

/**
 * The first message of a session started from the new-session composer. The composer creates the
 * session; the session's own composer sends this, so a message that cannot go out yet stays there
 * as its draft. Held in memory only, like any unsent draft.
 */
/** A first message goes out by itself only this soon after the create gesture. */
const SEND_WINDOW_MS = 60_000;
const drafts = new Map<string, { draft: NewSessionDraft; at: number; manual?: boolean }>();

export function offerNewSessionDraft(
  sessionId: string,
  draft: NewSessionDraft,
  now = Date.now(),
  manualScope?: string,
) {
  const key = manualScope ? JSON.stringify([manualScope, sessionId]) : sessionId;
  const offer = { draft, at: now, manual: manualScope !== undefined };
  drafts.set(key, offer);
  // If nobody took this offer, the creating composer can still keep the draft.
  return () => {
    if (drafts.get(key) !== offer) return false;
    return drafts.delete(key);
  };
}

/** Leaving the creating composer keeps its handoff available for manual sending. */
export function keepNewSessionDraftUnsent(sessionId: string) {
  const offer = drafts.get(sessionId);
  if (offer) offer.manual = true;
}

/**
 * The draft for this session, once: whoever takes it is the one that sends it. Opened much later,
 * the session gets it back as an unsent draft instead.
 */
export function takeNewSessionDraft(
  sessionId: string,
  now = Date.now(),
  manualScope?: string,
): (NewSessionDraft & ({ send: false } | { send: true; sendBefore: number })) | undefined {
  const scoped = manualScope ? JSON.stringify([manualScope, sessionId]) : undefined;
  const key = scoped && drafts.has(scoped) ? scoped : sessionId;
  const offer = drafts.get(key);
  drafts.delete(key);
  if (!offer) return;
  const sendBefore = offer.at + SEND_WINDOW_MS;
  return !offer.manual && now < sendBefore
    ? { ...offer.draft, send: true, sendBefore }
    : { ...offer.draft, send: false };
}

export type FirstMessageGrant = {
  sessionId: string;
  text: string;
  sendBefore: number;
  shown?: boolean;
};

export function firstMessageGrantCurrent(sendBefore: number | undefined) {
  return sendBefore === undefined || Date.now() < sendBefore;
}

/** Consume the grant before dispatch. An expired or edited handoff stays a manual draft. */
export function useAutoSubmitFirstMessage(
  grant: RefObject<FirstMessageGrant | undefined>,
  sessionId: string,
  text: string,
  ready: boolean,
  invalidated: boolean,
  submit: (sendBefore: number) => void,
) {
  useEffect(() => {
    const first = grant.current;
    if (!first) return;
    if (first.text === text) first.shown = true;
    if (
      first.sessionId !== sessionId ||
      (first.shown && first.text !== text) ||
      invalidated ||
      !firstMessageGrantCurrent(first.sendBefore)
    ) {
      grant.current = undefined;
    } else if (first.shown && ready) {
      grant.current = undefined;
      submit(first.sendBefore);
    }
  });
}

/** The workspace and Agent the last new session used, the composer's next default. */
export type NewSessionTarget = { workspaceId: string; agent: NewSessionAgent };

const TARGET_KEY = "agentkib.newSession.target";

export function readNewSessionTarget(): Partial<NewSessionTarget> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(TARGET_KEY) ?? "null");
    if (!value || typeof value !== "object") return {};
    const { workspaceId, agent } = value as Record<string, unknown>;
    const supported = newSessionAgentOf(agent);
    return {
      ...(typeof workspaceId === "string" ? { workspaceId } : {}),
      ...(supported ? { agent: supported } : {}),
    };
  } catch {
    return {};
  }
}

export function rememberNewSessionTarget(target: NewSessionTarget) {
  try {
    localStorage.setItem(TARGET_KEY, JSON.stringify(target));
  } catch {
    // Without storage the composer falls back to the first workspace and Codex.
  }
}
