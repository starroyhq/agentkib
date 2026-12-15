import {
  useCallback,
  useState,
  useLayoutEffect,
  useSyncExternalStore,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  Access,
  ConversationSessionSummary,
  Live,
  SessionCapabilities,
  WebClient,
} from "@agentkib/web-client";
import {
  sessionDegradationEntry,
  sessionDegradationAuthority,
  sessionDegradationScope,
  type DegradedWriteRefusal,
  type SessionWritePresentation,
  type SessionDegradationDraft,
} from "../../agents/session-degradation";
import { scopedDegradationSession } from "../../agents/session-degradation-authority";
import {
  captureRejectedSessionDraft,
  clearRejectedSessionDraft,
  clearRejectedSessionDrafts,
  syncSessionContinuationAuthority,
} from "../../session-continuation-drafts";
import type { ControlNotice, NotDispatchedReason } from "../../session-control";
import { isSessionInputControl, type PendingControl } from "./pending-controls";

export type SessionControlNotice = {
  online: boolean;
  notice?: ControlNotice;
  reason?: NotDispatchedReason;
  source?: PendingControl["kind"];
};

export type SessionWriteRefusal = {
  reason: DegradedWriteRefusal;
  runtime: string | undefined;
  revision: number;
};

type SessionEvidence = {
  refusal?: SessionWriteRefusal;
  presentation?: SessionWritePresentation;
};

function createSessionDegradationMemory() {
  let authority: string | undefined;
  const entries = new Map<string, SessionEvidence>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function clear() {
    authority = undefined;
    if (entries.size) {
      entries.clear();
      notify();
    }
  }
  return {
    accept(access: Access) {
      const next = sessionDegradationAuthority(access);
      if (next === authority) return;
      clear();
      authority = next;
    },
    clear,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read(scope: string | undefined) {
      return scope ? entries.get(scope) : undefined;
    },
    update(
      current: ConversationSessionSummary,
      access: Access | undefined,
      update: Partial<SessionEvidence>,
    ) {
      const scope = scopedDegradationSession(authority, current);
      if (!scope || scope !== sessionDegradationScope(current, access)) return;
      const previous = entries.get(scope);
      const next = { ...previous, ...update };
      if (next.refusal === previous?.refusal && next.presentation === previous?.presentation)
        return;
      entries.set(scope, next);
      notify();
    },
    parked(current: ConversationSessionSummary | undefined) {
      const scope = scopedDegradationSession(authority, current);
      return scope ? entries.get(scope) : undefined;
    },
  };
}

const memoryByClient = new WeakMap<WebClient, ReturnType<typeof createSessionDegradationMemory>>();
export function sessionDegradationMemory(client: WebClient) {
  let memory = memoryByClient.get(client);
  if (!memory) {
    memory = createSessionDegradationMemory();
    memoryByClient.set(client, memory);
  }
  return memory;
}

export function clearSessionDegradationScope(client: WebClient) {
  sessionDegradationMemory(client).clear();
  clearRejectedSessionDrafts(client);
}

export function acceptSessionDegradationScope(client: WebClient, access: Access) {
  sessionDegradationMemory(client).accept(access);
  syncSessionContinuationAuthority(client, access);
}

export function sessionEntryLive(
  live: Live | undefined,
  entry: RefObject<{ sessionId: string; ignoredId?: string } | undefined>,
) {
  if (!live) {
    entry.current = undefined;
    return;
  }
  if (entry.current?.sessionId !== live.sessionId)
    entry.current = {
      sessionId: live.sessionId,
      ...(live.continuationNotice === "background-ended"
        ? { ignoredId: live.continuationNoticeId ?? "legacy" }
        : {}),
    };
  // Another client may still observe this session. Only a later retirement is an event in this visit.
  if (
    live.continuationNotice === "background-ended" &&
    entry.current.ignoredId === (live.continuationNoticeId ?? "legacy")
  )
    return { ...live, continuationNotice: null };
  return live;
}

type NoticeContext = {
  current: ConversationSessionSummary | undefined;
  access: Access | undefined;
  live: Live | undefined;
  readDraft(): SessionDegradationDraft;
};

export function useSessionControlNotices(
  client: WebClient,
  readSelection: () => NoticeContext,
  retry: { clear(): void },
  publishLive?: (live: Live | undefined) => void,
) {
  const [notice, setNoticeState] = useState<SessionControlNotice>({ online: false });
  const setNotice = useCallback<SessionNoticeSetter>(
    (...reported) => {
      if (reported[0] !== "notDispatched") retry.clear();
      setNoticeState(recordSessionControlNotice(client, readSelection(), ...reported));
    },
    [client, readSelection, retry],
  );
  const setOnline = useCallback(
    (next: SetStateAction<boolean>) => {
      if (next === false) publishLive?.(undefined);
      setNoticeState((value) => {
        const online = typeof next === "function" ? next(value.online) : next;
        return { ...value, online, reason: online ? value.reason : undefined };
      });
    },
    [publishLive],
  );
  return { connectionNotice: notice, setConnectionNotice: setNoticeState, setNotice, setOnline };
}

function recordSessionControlNotice(
  client: WebClient,
  { current, access, live, readDraft }: NoticeContext,
  notice?: ControlNotice,
  reason?: NotDispatchedReason,
  source?: PendingControl["kind"],
) {
  const reasonForHold =
    current && notice === "notDispatched" && source && isSessionInputControl(source)
      ? sessionDegradationEntry(current.agent)?.holdRefusal(reason)
      : undefined;
  if (current && reasonForHold) {
    captureRejectedSessionDraft(client, current, access, readDraft());
    sessionDegradationMemory(client).update(current, access, {
      refusal: {
        reason: reasonForHold,
        runtime: live?.runtimeBootId,
        revision: live?.revision ?? -1,
      },
    });
  } else if (notice === "accepted" && source && isSessionInputControl(source)) {
    clearRejectedSessionDraft(client, current, access);
  }
  return (previous: SessionControlNotice): SessionControlNotice => ({
    ...previous,
    notice,
    reason: notice === "notDispatched" ? reason : undefined,
    source: notice ? source : undefined,
  });
}

export function useSessionDegradationEvidence(
  client: WebClient,
  current: ConversationSessionSummary | undefined,
  access: Access | undefined,
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
  setNotice: Dispatch<SetStateAction<SessionControlNotice>>,
) {
  const memory = sessionDegradationMemory(client);
  const scope = sessionDegradationScope(current, access);
  const evidence = useSyncExternalStore(memory.subscribe, () => memory.read(scope));
  const entry = sessionDegradationEntry(current?.agent);
  const presentation =
    current && entry?.writePresentation({ selected: current.id, current, live, capabilities });
  useLayoutEffect(() => {
    if (!scope || !current || !presentation || !entry) return;
    const refusal = memory.read(scope)?.refusal;
    const release =
      refusal &&
      presentation === "writable" &&
      live &&
      capabilities?.features.send?.available &&
      entry.clearsRefusal(live, refusal);
    memory.update(current, access, { presentation, refusal: release ? undefined : refusal });
    if (release && refusal)
      setNotice((previous) =>
        previous.notice === "notDispatched" &&
        previous.reason === refusal.reason &&
        previous.source &&
        isSessionInputControl(previous.source)
          ? { online: previous.online }
          : previous,
      );
  }, [access, capabilities, current, entry, live, memory, presentation, scope, setNotice]);
  return {
    writeRefusal: evidence?.refusal,
    retainedWriteState: evidence?.presentation,
    writeEvidenceVerified: !!presentation,
  };
}

export type SessionNoticeSetter = (
  notice?: ControlNotice,
  reason?: NotDispatchedReason,
  source?: PendingControl["kind"],
) => void;
