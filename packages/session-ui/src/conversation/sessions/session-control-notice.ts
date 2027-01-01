import { queueActionRead } from "./queue-write-grant";
import {
  observeQueueResume,
  rememberQueueResumeHold,
  useQueueResumeHolds,
  type QueueResumeObservation,
} from "./queue-resume-feedback";
import {
  useCallback,
  useEffect,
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
  type ResolvedHistoryReference,
  type SessionAction,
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
  claimSourceSessionInput,
  clearRejectedSessionDrafts,
  readConfirmedSessionInput,
  readRejectedSessionDraft,
  settleSourceSessionInput,
  type SourceSessionInputClaim,
  type ContinueInNewSession,
  syncSessionContinuationAuthority,
} from "../../session-continuation-drafts";
import type { NotDispatchedReason, OutcomeDraftItems } from "../../session-control";
import { isSessionInputControl, type PendingControl } from "./pending-controls";
import type { InteractionLocale as Locale } from "../../interaction-model";

export type ControlNotice =
  | "accepted"
  | "uncertain"
  | "notDispatched"
  | "interactionExpired"
  | "interactionHandledElsewhere";
/** Expected client card state for a rejected interaction submission without automatic replay. */
export type InteractionRefusalCardState =
  | "expired"
  | "handled-elsewhere"
  | "not-delivered"
  | "checking";

export function classifyInteractionRefusal(error: unknown): InteractionRefusalCardState {
  if (error instanceof ApiError) {
    if (error.code === REMOTE_ERROR_CODES.interactionExpired) {
      return error.reason === REMOTE_ERROR_CODES.interactionHandledElsewhere
        ? "handled-elsewhere"
        : "expired";
    }
    if (error.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched) {
      return "not-delivered";
    }
  }
  return "checking";
}

export type SessionControlNotice = {
  online: boolean;
  notice?: ControlNotice;
  reason?: NotDispatchedReason;
  source?: PendingControl["kind"];
  queueResumeObservation?: QueueResumeObservation;
};

type SetControlNotice = (
  notice?: ControlNotice,
  reason?: NotDispatchedReason,
  source?: PendingControl["kind"],
  queueResumeObservation?: QueueResumeObservation,
) => void;

export function useSessionControlNotice(
  client: WebClient,
  selected: string,
  setConnectionNotice: Dispatch<SetStateAction<SessionControlNotice>>,
  retryAction: { clear(): void },
) {
  const { clearResumeHold, queueResumeHold, blocksQueueResume } = useQueueResumeHolds(
    client,
    selected,
  );
  const setNotice = useCallback<SetControlNotice>(
    (notice, reason, source, queueResumeObservation) => {
      if (notice === "notDispatched")
        rememberQueueResumeHold(client, queueResumeObservation, reason);
      if (notice !== "notDispatched") retryAction.clear();
      setConnectionNotice((value) => ({
        ...value,
        notice,
        reason: notice === "notDispatched" ? reason : undefined,
        source: notice ? source : undefined,
        queueResumeObservation,
      }));
    },
    [client, retryAction, setConnectionNotice],
  );
  const clearQueueResumeNotice = useCallback(
    (observation: QueueResumeObservation) => {
      clearResumeHold(observation);
      setConnectionNotice((previous) =>
        previous.queueResumeObservation === observation ? { online: previous.online } : previous,
      );
    },
    [clearResumeHold, setConnectionNotice],
  );
  return {
    setNotice,
    clearQueueResumeNotice,
    queueResumeHold,
    blocksQueueResume,
    actionNotice: createActionNotice.bind(undefined, client, setNotice),
  };
}

function createActionNotice(
  client: WebClient,
  setNotice: SetControlNotice,
  action: PendingControl["kind"],
  requestId: string,
  access: Parameters<typeof observeQueueResume>[1],
  live: Parameters<typeof observeQueueResume>[2],
  fields: Parameters<typeof queueActionRead>[0],
) {
  return (
    state: "accepted" | "notDispatched" | "uncertain",
    reason?: SessionControlNotice["reason"],
    showResult = true,
  ) => {
    const observation =
      action === "queue-resume" && state !== "uncertain"
        ? observeQueueResume(requestId, access, live, queueActionRead(fields)?.queue)
        : undefined;
    if (showResult) setNotice(state, reason, action, observation);
    else if (state === "notDispatched") rememberQueueResumeHold(client, observation, reason);
  };
}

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
  action?: "send" | "steer" | "queue-add";
  afterAccepted?: () => void;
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
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function clear() {
    authority = undefined;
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
    settleInput(
      client: WebClient,
      current: ConversationSessionSummary | undefined,
      access: Access | undefined,
      requestId: string,
      result?: InputReceipt,
      evidence?: { action?: string; runtime?: string },
    ) {
      const scope = activeScope(current, access);
      if (!scope) return;
      const settled = settleSourceSessionInput(
        client,
        current,
        access,
        requestId,
        result?.kind === "refused" ? "not-dispatched" : (result?.kind ?? "unknown"),
        evidence,
      );
      if (result?.kind !== "refused" || !settled?.refused) {
        if (result?.kind === "accepted") {
          const unsettled = refusals.get(scope);
          const cleared = new Set([requestId, ...(settled?.clearedRefusalRequestIds ?? [])]);
          if (unsettled && [...cleared].some((id) => unsettled.delete(id))) {
            if (unsettled.size) updateScope(scope, { refusal: [...unsettled.values()].at(-1) });
            else {
              refusals.delete(scope);
              updateScope(scope, { refusal: undefined });
            }
          }
        }
        return;
      }
      const { attempt, latest } = settled;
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

function matchesSessionInputBinding(
  binding: Readonly<Record<string, unknown>>,
  attempt: SessionInputAttempt,
) {
  const expected = {
    requestId: attempt.requestId,
    sessionId: attempt.current.id,
    workspaceId: attempt.current.workspace_id,
    operation: attempt.action,
    runtimeBootId: attempt.observed.runtimeBootId,
  };
  return Object.entries(expected).every(
    ([field, value]) => !Object.hasOwn(binding, field) || binding[field] === value,
  );
}

function confirmsSessionInput(result: unknown, attempt: SessionInputAttempt) {
  if (!result || typeof result !== "object") return false;
  const ack = result as Record<string, unknown>;
  return (
    ack.accepted === true &&
    ack.requestId === attempt.requestId &&
    ack.sessionId === attempt.current.id &&
    (ack.controlOutcome === undefined || ack.controlOutcome === "accepted") &&
    matchesSessionInputBinding(ack, attempt)
  );
}

export function retryDraftItems(items: OutcomeDraftItems | undefined) {
  return (
    items && {
      historyReferences: items.historyReferences,
      resourceSelections: items.resourceSelections,
    }
  );
}

export function prepareSessionActionInput(
  {
    client,
    current,
    access,
    action,
  }: {
    client: WebClient;
    current: ConversationSessionSummary | undefined;
    access: Access;
    action: SessionAction;
  },
  {
    messageValue,
    historyReferencesValue,
  }: {
    messageValue: RefObject<string>;
    historyReferencesValue: RefObject<ResolvedHistoryReference[]>;
  },
  composer: { peekFiles?(): readonly File[] } | undefined,
  items: OutcomeDraftItems | undefined,
) {
  if (
    !current ||
    !sessionDegradationEntry(current.agent) ||
    (action !== "steer" && action !== "queue-add")
  )
    return;
  const draft = {
    text: messageValue.current,
    files: [...(composer?.peekFiles?.() ?? [])],
    references: historyReferencesValue.current,
  };
  const claim = items?.continuationInput ?? claimSourceSessionInput(client, current, access, draft);
  return {
    draft,
    claim,
    blocked: !claim,
    attempt(requestId: string, observed: SessionInputAttempt["observed"]): SessionInputAttempt {
      return { current, access, requestId, observed, action, draft };
    },
  };
}

export async function trackSessionInput<T>(
  client: WebClient,
  attempt: SessionInputAttempt | undefined,
  accessRef: RefObject<Access | undefined>,
  catalog: RefObject<ConversationSessionSummary[]>,
  refusalReason: (
    agent: string | undefined,
    ...reasons: (string | undefined)[]
  ) => NotDispatchedReason | undefined,
  dispatch: () => Promise<T>,
  inputClaim?: SourceSessionInputClaim,
) {
  if (!attempt || !sessionDegradationEntry(attempt.current.agent)) return dispatch();
  const { current, requestId } = attempt;
  const currentRecord = catalog.current.find(({ id }) => id === current.id);
  if (
    sessionDegradationScope(currentRecord, accessRef.current) !==
    sessionDegradationScope(current, attempt.access)
  )
    throw new ApiError(409, "session-state-unavailable", "not-dispatched");
  const claimedHere = inputClaim === undefined;
  const claim =
    inputClaim ?? claimSourceSessionInput(client, current, attempt.access, attempt.draft);
  if (!claim?.bind({ ...attempt, access: accessRef.current! })) {
    if (claimedHere) claim?.finish();
    throw new ApiError(409, "session-state-unavailable", "not-dispatched");
  }
  const memory = sessionDegradationMemory(client);
  const settle = (result?: InputReceipt) =>
    memory.settleInput(client, current, accessRef.current, requestId, result);
  const unconfirmedSessionInput = () =>
    new ApiError(409, REMOTE_ERROR_CODES.outcomeUnknown, "unknown");
  try {
    const result = await dispatch();
    if (!confirmsSessionInput(result, attempt)) throw unconfirmedSessionInput();
    settle({ kind: "accepted" });
    return result;
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched
    ) {
      if (!matchesSessionInputBinding(error.controlBinding ?? {}, attempt)) {
        settle();
        throw unconfirmedSessionInput();
      }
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
    } else settle();
    throw error;
  } finally {
    if (claimedHere) claim.finish();
  }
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
    if (!scope || !current) {
      restored.current = undefined;
      return;
    }
    if (!recoveredInput || restored.current === recoveredInput) return;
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
