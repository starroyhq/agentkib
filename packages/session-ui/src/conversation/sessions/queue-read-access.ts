import { subscribeSessionInvalidation } from "@agentkib/conversation-state";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import {
  ApiError,
  REMOTE_ERROR_CODES,
  type Access,
  type ConversationSessionSummary,
  type Live,
  type SessionCapabilities,
  type SessionQueue,
  type WebClient,
} from "@agentkib/web-client";
import { capabilityAccessBinding } from "../../use-session-capabilities";
import { capabilityReadStart, nextQueueObservationOrder } from "./queue-read-order";

type QueueSource = {
  selected: string;
  client: WebClient;
  current?: ConversationSessionSummary;
  access?: Access | null;
  live?: Live;
  capabilities?: SessionCapabilities;
};

export function isReleasedQueueRead(error: unknown) {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    (error.code === REMOTE_ERROR_CODES.sessionReleased ||
      error.reason === REMOTE_ERROR_CODES.sessionReleased)
  );
}

export function isQueueBindingRefusal(
  reason: string | undefined,
  providerReasons?: readonly string[],
) {
  return (
    reason !== undefined &&
    (reason === REMOTE_ERROR_CODES.accessChanged ||
      reason === REMOTE_ERROR_CODES.accessEnded ||
      reason === REMOTE_ERROR_CODES.workspaceNotAuthorized ||
      reason === REMOTE_ERROR_CODES.permissionDenied ||
      reason === REMOTE_ERROR_CODES.sessionWorkspaceMismatch ||
      reason === REMOTE_ERROR_CODES.sessionUnavailable ||
      reason === "session-archived" ||
      providerReasons?.includes(reason) === true)
  );
}

export function isQueueAuthorityFailure(error: unknown, providerReasons?: readonly string[]) {
  return (
    error instanceof ApiError &&
    (error.status === 401 ||
      error.status === 403 ||
      isQueueBindingRefusal(error.code, providerReasons) ||
      isQueueBindingRefusal(error.reason, providerReasons))
  );
}

function queueAuthority({ selected, current, access, live, capabilities }: QueueSource) {
  const state = live?.sessionId === selected ? live : undefined;
  return JSON.stringify([
    selected,
    current?.id === selected ? current.agent : undefined,
    current?.id === selected ? current.workspace_id : undefined,
    state?.workspaceId,
    capabilityAccessBinding(access ?? undefined),
    access?.historySearchScope,
    access?.accountLogin?.accountId,
    access?.accountLogin?.bound,
    state?.runtimeBootId ??
      (capabilities?.sessionId === selected ? capabilities.runtimeBootId : undefined),
    state?.connectionGeneration,
    state?.sendScope?.bindingId,
    state?.queueAppendScope,
  ]);
}

type QueueReadState = {
  generation: number;
  blocked?: { kind: "released" | "unverified"; since: number; reason?: string };
};

function createQueueReadBoundary(client: WebClient, authority: string) {
  let state: QueueReadState = { generation: 0 };
  const listeners = new Set<() => void>();
  let latest: { started: number; after: number; fingerprint: string; token: object } | undefined;
  const publish = (next: QueueReadState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const block = (kind: NonNullable<QueueReadState["blocked"]>["kind"], reason?: string) => {
    if (state.blocked?.kind === kind && state.blocked.reason === reason) return;
    // Capability recovery reopens reads with a new generation and no list proof.
    latest = undefined;
    publish({
      generation: state.generation + 1,
      blocked: { kind, since: nextQueueObservationOrder(), reason },
    });
  };
  return {
    client,
    authority,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    readCurrent: (generation: number) => !state.blocked && state.generation === generation,
    confirmQueue(started: number, queue: SessionQueue) {
      const fingerprint = JSON.stringify([
        queue.paused === true,
        queue.requiresResume === true,
        queue.unconfirmedItemIds ?? [],
        queue.data,
      ]);
      const previous = latest?.fingerprint === fingerprint ? latest : undefined;
      if (latest && started < latest.started)
        return previous && started > previous.after ? previous.token : undefined;
      const token = previous?.token ?? {};
      latest = { started, after: previous?.after ?? latest?.started ?? 0, fingerprint, token };
      if (!previous) publish({ ...state });
      return token;
    },
    queueCurrent: (token: object | undefined) => token !== undefined && token === latest?.token,
    invalidateQueue() {
      if (!latest) return;
      latest = undefined;
      publish({ ...state });
    },
    block,
    observe(
      feature: { available: boolean; reason?: string },
      started: number | undefined,
      invalid: boolean,
    ) {
      if (state.blocked && (started ?? 0) <= state.blocked.since) return;
      if (!feature.available && feature.reason === REMOTE_ERROR_CODES.sessionReleased)
        block("released");
      else if (invalid) block("unverified", feature.reason);
      else if (state.blocked) publish({ generation: state.generation });
    },
  };
}

export const QueueReadBoundary = createContext<ReturnType<typeof createQueueReadBoundary> | null>(
  null,
);

export function useQueueReadBoundary(
  source: QueueSource,
  parent?: ReturnType<typeof createQueueReadBoundary> | null,
) {
  const { client, selected } = source;
  const authority = queueAuthority(source);
  const local = useMemo(() => createQueueReadBoundary(client, authority), [client, authority]);
  const inherited = parent && parent.client === client && parent.authority === authority;
  useLayoutEffect(() => {
    if (inherited || !client) return;
    const unsubscribe = subscribeSessionInvalidation(client, (id, domains) => {
      if ((!id || id === selected) && (domains.includes("queue") || domains.includes("receipts")))
        local.invalidateQueue();
    });
    return () => {
      unsubscribe();
      local.invalidateQueue();
    };
  }, [client, inherited, local, selected]);
  return inherited ? parent : local;
}

// Both queue surfaces and the status probe share a refusal before the next capability read.
export function useQueueReadAccess(
  source: QueueSource,
  permitted: boolean,
  providerReasons?: readonly string[],
) {
  const parent = useContext(QueueReadBoundary);
  const scope = useQueueReadBoundary(source, parent);
  const observed = useSyncExternalStore(scope.subscribe, scope.getSnapshot, scope.getSnapshot);
  const { capabilities, live, selected } = source;
  const runtime = live?.sessionId === selected ? live.runtimeBootId : undefined;
  const verified =
    capabilities?.sessionId === selected &&
    (!runtime || !capabilities.runtimeBootId || capabilities.runtimeBootId === runtime)
      ? capabilities
      : undefined;
  const feature = verified?.features["queue-list"];
  const started = capabilityReadStart(verified);
  const newer = !observed.blocked || (started ?? 0) > observed.blocked.since;
  const refusal = feature?.available === false ? feature.reason : undefined;
  const reason = newer ? refusal : observed.blocked?.reason;
  const projectedRelease = refusal === REMOTE_ERROR_CODES.sessionReleased;
  const invalid = isQueueBindingRefusal(refusal, providerReasons);
  const markReleased = useCallback(() => {
    if (permitted) scope.block("released");
  }, [permitted, scope]);
  useLayoutEffect(() => {
    if (permitted && feature) scope.observe(feature, started, invalid);
  }, [feature, invalid, permitted, scope, started]);

  const released =
    permitted &&
    !(newer && invalid) &&
    ((newer && projectedRelease) || observed.blocked?.kind === "released");
  const blocked = permitted && (released || (newer && invalid) || observed.blocked !== undefined);
  const canRetainReleased = released && (projectedRelease || feature?.available === true);
  return {
    scope,
    generation: observed.generation,
    blocked,
    released,
    reason,
    canRetainReleased,
    markReleased,
  };
}
