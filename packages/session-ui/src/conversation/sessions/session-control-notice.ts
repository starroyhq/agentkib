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
  clearRejectedSessionDrafts,
  readConfirmedSessionInput,
  readRejectedSessionDraft,
  readRejectedSessionInput,
  settleAcceptedSessionDraft,
  type ContinueInNewSession,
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
  requestId: string;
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

type InputReceipt = { kind: "accepted" } | { kind: "refused"; reason?: NotDispatchedReason };

type SessionEvidence = {
  refusal?: SessionWriteRefusal;
  recoveredInput?: string;
  presentation?: SessionWritePresentation;
};

function createSessionDegradationMemory() {
  let authority: string | undefined;
  const entries = new Map<string, SessionEvidence>();
  const refusals = new Map<string, Map<string, SessionWriteRefusal>>();
  const inputs = new Map<
    string,
    {
      latest: string;
      requests: Map<
        string,
        SessionInputAttempt & {
          edited?: SessionDegradationDraft;
          retainedBeforeSend?: ReturnType<typeof readRejectedSessionInput>;
        }
      >;
    }
  >();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function clear() {
    authority = undefined;
    inputs.clear();
    refusals.clear();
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
    publishWriteEvidence(
      current: ConversationSessionSummary,
      access: Access | undefined,
      presentation: SessionWritePresentation,
      clears: (refusal: SessionWriteRefusal) => boolean,
    ) {
      const scope = activeScope(current, access);
      if (!scope) return;
      const unsettled = refusals.get(scope);
      const prior = entries.get(scope)?.refusal;
      if (unsettled) {
        for (const [id, refusal] of unsettled) if (clears(refusal)) unsettled.delete(id);
        if (!unsettled.size) refusals.delete(scope);
      }
      const refusal = unsettled && [...unsettled.values()].at(-1);
      updateScope(scope, { presentation, refusal });
      return refusal ? undefined : prior;
    },
    beginInput(client: WebClient, attempt: SessionInputAttempt) {
      const { current, access, requestId } = attempt;
      const scope = activeScope(current, access);
      if (!scope) return;
      const pending = inputs.get(scope) ?? { latest: requestId, requests: new Map() };
      pending.latest = requestId;
      pending.requests.set(requestId, {
        ...attempt,
        draft: {
          ...attempt.draft,
          files: [...attempt.draft.files],
          references: [...attempt.draft.references],
        },
        retainedBeforeSend: readRejectedSessionInput(client, current, access),
      });
      inputs.set(scope, pending);
    },
    editInput(
      current: ConversationSessionSummary | undefined,
      access: Access | undefined,
      draft: Partial<SessionDegradationDraft>,
    ) {
      const scope = activeScope(current, access);
      const pending = scope ? inputs.get(scope) : undefined;
      const attempt = pending?.requests.get(pending.latest);
      if (attempt) attempt.edited = { ...(attempt.edited ?? attempt.draft), ...draft };
    },
    settleInput(
      client: WebClient,
      current: ConversationSessionSummary | undefined,
      access: Access | undefined,
      requestId: string,
      result?: InputReceipt,
    ) {
      const scope = activeScope(current, access);
      const pending = scope ? inputs.get(scope) : undefined;
      const attempt = pending?.requests.get(requestId);
      if (!scope || !pending || !attempt) return;
      pending.requests.delete(requestId);
      if (!pending.requests.size) inputs.delete(scope);
      if (result?.kind === "accepted" && attempt.retainedBeforeSend)
        settleAcceptedSessionDraft(
          client,
          attempt.current,
          attempt.access,
          attempt.draft,
          attempt.retainedBeforeSend,
          pending.latest === requestId,
        );
      if (result?.kind !== "refused") return;
      const latest = pending.latest === requestId;
      captureRejectedSessionDraft(
        client,
        attempt.current,
        attempt.access,
        requestId,
        attempt.draft,
        latest ? (attempt.edited ?? attempt.draft) : undefined,
      );
      const held = sessionDegradationEntry(attempt.current.agent)?.holdRefusal(result.reason);
      let refusal: SessionWriteRefusal | undefined;
      if (held) {
        refusal = {
          requestId,
          reason: held,
          runtime: attempt.observed.runtimeBootId,
          revision: attempt.observed.revision,
        };
        const unsettled = refusals.get(scope) ?? new Map<string, SessionWriteRefusal>();
        unsettled.set(requestId, refusal);
        refusals.set(scope, unsettled);
      }
      // Even a superseded draft can establish a write refusal.
      updateScope(scope, {
        ...(refusal && { refusal }),
        ...(latest && { recoveredInput: requestId }),
      });
    },
    reconcileCatalog(records: readonly ConversationSessionSummary[]) {
      for (const [scope, pending] of inputs) {
        const attempt = pending.requests.values().next().value;
        const current = records.find((item) => item.id === attempt?.current.id);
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

export function continueFromMetadataOnlyHistory(
  client: WebClient,
  current: ConversationSessionSummary,
  access: Access | undefined,
  continueInNewSession: ContinueInNewSession,
) {
  const scope = sessionDegradationScope(current, access);
  const requestId = sessionDegradationMemory(client).read(scope)?.refusal?.requestId;
  const confirmed = requestId && readConfirmedSessionInput(client, current, access, requestId);
  if (confirmed) continueInNewSession(confirmed, requestId);
  else continueInNewSession({ text: "", files: [], references: [] });
}

function confirmsSessionInput(result: unknown, attempt: SessionInputAttempt) {
  if (!result || typeof result !== "object") return false;
  const ack = result as Record<string, unknown>;
  return (
    ack.accepted === true &&
    ack.requestId === attempt.requestId &&
    ack.sessionId === attempt.current.id &&
    (ack.controlOutcome === undefined || ack.controlOutcome === "accepted") &&
    (ack.runtimeBootId === undefined || ack.runtimeBootId === attempt.observed.runtimeBootId)
  );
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
  const settle = (result?: InputReceipt) =>
    memory.settleInput(
      client,
      catalog.current.find(({ id }) => id === current.id),
      accessRef.current,
      requestId,
      result,
    );
  memory.beginInput(client, attempt);
  return dispatch().then(
    (result) => {
      settle(confirmsSessionInput(result, attempt) ? { kind: "accepted" } : undefined);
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
            ? { kind: "refused", reason: refusalReason(current.agent, error.reason, error.code) }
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

export function useSessionControlNotices(
  retry: { clear(): void },
  publishLive?: (live: Live | undefined) => void,
) {
  const [notice, setNoticeState] = useState<SessionControlNotice>({ online: false });
  const setNotice = useCallback<SessionNoticeSetter>(
    (...reported) => {
      if (reported[0] !== "notDispatched") retry.clear();
      setNoticeState(recordSessionControlNotice(...reported));
    },
    [retry],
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
  notice?: ControlNotice,
  reason?: NotDispatchedReason,
  source?: PendingControl["kind"],
) {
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
    const released = memory.publishWriteEvidence(
      current,
      access,
      presentation,
      (refusal) =>
        presentation === "writable" &&
        !!live &&
        !!capabilities?.features.send?.available &&
        entry.clearsRefusal(live, refusal),
    );
    if (released)
      setNotice((previous) =>
        previous.notice === "notDispatched" &&
        previous.reason === released.reason &&
        previous.source &&
        isSessionInputControl(previous.source)
          ? { online: previous.online }
          : previous,
      );
  }, [
    access,
    capabilities,
    current,
    entry,
    evidence?.refusal,
    live,
    memory,
    presentation,
    scope,
    setNotice,
  ]);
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
