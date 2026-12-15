import {
  useCallback,
  useState,
  useLayoutEffect,
  useSyncExternalStore,
  type Dispatch,
  type RefObject,
  useRef,
  type SetStateAction,
} from "react";
import {
  ApiError,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  type Access,
  type ConversationSessionSummary,
  type Live,
  type SessionCapabilities,
  type WebClient,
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
  readRejectedSessionDraft,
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

export type SessionInputAttempt = {
  requestId: string;
  current: ConversationSessionSummary;
  access: Access;
  observed: Pick<Live, "runtimeBootId" | "revision">;
  draft: SessionDegradationDraft;
};

type SessionEvidence = {
  refusal?: SessionWriteRefusal;
  recoveredInput?: string;
  presentation?: SessionWritePresentation;
};

function createSessionDegradationMemory() {
  let authority: string | undefined;
  const entries = new Map<string, SessionEvidence>();
  const inputs = new Map<string, SessionInputAttempt>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function clear() {
    authority = undefined;
    inputs.clear();
    if (entries.size) {
      entries.clear();
      notify();
    }
  }
  function activeScope(current: ConversationSessionSummary | undefined, access?: Access) {
    const scope = scopedDegradationSession(authority, current);
    return scope === sessionDegradationScope(current, access) ? scope : undefined;
  }
  function updateScope(scope: string, changes: Partial<SessionEvidence>) {
    const previous = entries.get(scope);
    const next = { ...previous, ...changes };
    if (
      next.refusal === previous?.refusal &&
      next.presentation === previous?.presentation &&
      next.recoveredInput === previous?.recoveredInput
    )
      return;
    entries.set(scope, next);
    notify();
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
      changes: Partial<SessionEvidence>,
    ) {
      const scope = activeScope(current, access);
      if (scope) updateScope(scope, changes);
    },
    beginInput(attempt: SessionInputAttempt) {
      const scope = activeScope(attempt.current, attempt.access);
      if (scope) inputs.set(scope, attempt);
    },
    editInput(
      current: ConversationSessionSummary | undefined,
      access: Access | undefined,
      draft: Partial<SessionDegradationDraft>,
    ) {
      const scope = activeScope(current, access);
      const attempt = scope && inputs.get(scope);
      if (attempt) attempt.draft = { ...attempt.draft, ...draft };
    },
    settleInput(
      client: WebClient,
      current: ConversationSessionSummary | undefined,
      access: Access | undefined,
      requestId: string,
      rejected?: { reason?: NotDispatchedReason },
    ) {
      const scope = activeScope(current, access);
      const attempt = scope && inputs.get(scope);
      if (!scope || !attempt || attempt.requestId !== requestId) return false;
      inputs.delete(scope);
      if (!rejected) return false;
      const held = sessionDegradationEntry(attempt.current.agent)?.holdRefusal(rejected.reason);
      // The draft and refusal use the original request's scope and the version it tried to write.
      captureRejectedSessionDraft(client, attempt.current, attempt.access, attempt.draft);
      updateScope(scope, {
        ...(held && {
          refusal: {
            reason: held,
            runtime: attempt.observed.runtimeBootId,
            revision: attempt.observed.revision,
          },
        }),
        recoveredInput: requestId,
      });
      return true;
    },
    reconcileCatalog(records: readonly ConversationSessionSummary[]) {
      for (const [scope, attempt] of inputs) {
        const current = records.find((item) => item.id === attempt.current.id);
        if (scope !== scopedDegradationSession(authority, current)) inputs.delete(scope);
      }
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

export function trackSessionInput<T>(
  client: WebClient,
  attempt: SessionInputAttempt | undefined,
  accessRef: RefObject<Access | undefined>,
  catalog: RefObject<ConversationSessionSummary[]>,
  refusalReason: (
    agent: string | undefined,
    ...reasons: (string | undefined)[]
  ) => NotDispatchedReason | undefined,
  dispatch: () => Promise<T>,
) {
  if (!attempt || !sessionDegradationEntry(attempt.current.agent)) return dispatch();
  const { current, requestId } = attempt;
  const memory = sessionDegradationMemory(client);
  const settle = (rejected?: { reason?: NotDispatchedReason }) =>
    memory.settleInput(
      client,
      catalog.current.find(({ id }) => id === current.id),
      accessRef.current,
      requestId,
      rejected,
    );
  memory.beginInput(attempt);
  return dispatch().then(
    (result) => {
      settle();
      return result;
    },
    (error: unknown) => {
      if (
        error instanceof ApiError &&
        error.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched
      ) {
        const authorized =
          error.status !== 401 &&
          error.status !== 403 &&
          error.code !== REMOTE_ERROR_CODES.accessEnded &&
          error.code !== REMOTE_ERROR_CODES.accessChanged;
        settle(
          authorized
            ? { reason: refusalReason(current.agent, error.reason, error.code) }
            : undefined,
        );
      }
      throw error;
    },
  );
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
};

export function useSessionControlNotices(
  client: WebClient,
  selection: RefObject<string>,
  catalog: RefObject<ConversationSessionSummary[]>,
  accessRef: RefObject<Access | undefined>,
  retry: { clear(): void },
  publishLive?: (live: Live | undefined) => void,
) {
  const [notice, setNoticeState] = useState<SessionControlNotice>({ online: false });
  const setNotice = useCallback<SessionNoticeSetter>(
    (...reported) => {
      if (reported[0] !== "notDispatched") retry.clear();
      const current = catalog.current.find(({ id }) => id === selection.current);
      setNoticeState(
        recordSessionControlNotice(client, { current, access: accessRef.current }, ...reported),
      );
    },
    [client, selection, catalog, accessRef, retry],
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
  { current, access }: NoticeContext,
  notice?: ControlNotice,
  reason?: NotDispatchedReason,
  source?: PendingControl["kind"],
) {
  if (notice === "accepted" && source && isSessionInputControl(source))
    clearRejectedSessionDraft(client, current, access);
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
  restoreDraft: (draft: SessionDegradationDraft, scope: string) => void,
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
  const recoveredInput = evidence?.recoveredInput;
  const restored = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!scope || !recoveredInput || restored.current === recoveredInput) return;
    restored.current = recoveredInput;
    const draft = readRejectedSessionDraft(client, current, access);
    if (draft) restoreDraft(draft, scope);
  }, [scope, recoveredInput, client, current, access, restoreDraft]);
  return {
    recoveredInput,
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
