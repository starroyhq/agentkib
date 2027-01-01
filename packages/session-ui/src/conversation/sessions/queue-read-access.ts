import { subscribeSessionInvalidation } from "@agentkib/conversation-state";
import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import {
  REMOTE_ERROR_CODES,
  type Access,
  type ConversationSessionSummary,
  type Live,
  type SessionCapabilities,
  type SessionQueue,
  type WebClient,
} from "@agentkib/web-client";
import { capabilityAccessBinding } from "../../use-session-capabilities";
import {
  capabilityReadStart,
  nextQueueObservationOrder,
  subscribeQueueReadAuthorityRevocation,
  subscribeQueueReadRevocation,
} from "./queue-read-order";
import {
  isQueueAuthorityFailure,
  isQueueBindingRefusal,
  isReleasedQueueRead,
} from "./queue-read-authority";

type QueueSource = {
  selected: string;
  client: WebClient;
  current?: ConversationSessionSummary;
  access?: Access | null;
  live?: Live;
  capabilities?: SessionCapabilities;
};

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
  archivedRevokedSince: number;
  blocked?: { kind: "released" | "unverified"; since: number; reason?: string };
};

function createQueueReadBoundary(client: WebClient, sessionId: string, authority: string) {
  let state: QueueReadState = { generation: 0, archivedRevokedSince: 0 };
  const listeners = new Set<() => void>();
  let revokedAt = 0;
  let latest: { started: number; after: number; fingerprint: string; token: object } | undefined;
  const publish = (next: QueueReadState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const invalidateQueue = (next: QueueReadState = state) => {
    revokedAt = nextQueueObservationOrder();
    latest = undefined;
    publish({ ...next });
  };
  const revokeArchivedAuthority = () => {
    const order = nextQueueObservationOrder();
    revokedAt = order;
    latest = undefined;
    publish({ ...state, archivedRevokedSince: order });
  };
  const block = (kind: NonNullable<QueueReadState["blocked"]>["kind"], reason?: string) => {
    if (state.blocked?.kind === kind && state.blocked.reason === reason) return;
    const since = nextQueueObservationOrder();
    invalidateQueue({
      generation: state.generation + 1,
      archivedRevokedSince: since,
      blocked: { kind, since, reason },
    });
  };
  const readCurrent = (generation: number, started = Number.POSITIVE_INFINITY) =>
    !state.blocked && state.generation === generation && started > revokedAt;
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
    readCurrent,
    confirmQueue(selected: string, generation: number, started: number, queue: SessionQueue) {
      // The only issuer is a successful list begun after the last revocation.
      if (selected !== sessionId || !readCurrent(generation, started)) return;
      const fingerprint = JSON.stringify([
        queue.paused === true,
        queue.requiresResume === true,
        queue.reason ?? null,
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
    queueReadIsLatest: (started: number) => latest?.started === started,
    invalidateQueue: () => invalidateQueue(),
    revokeArchivedAuthority,
    rejectQueueRead(error: unknown, started: number, providerReasons?: readonly string[]) {
      if (started <= revokedAt) return false;
      if (isReleasedQueueRead(error)) block("released");
      else if (isQueueAuthorityFailure(error, providerReasons)) block("unverified");
      else {
        invalidateQueue();
        return false;
      }
      return true;
    },
    observe(
      feature: { available: boolean; reason?: string },
      started: number | undefined,
      invalid: boolean,
    ) {
      if (state.blocked && (started ?? 0) <= state.blocked.since) return;
      if (!feature.available && feature.reason === REMOTE_ERROR_CODES.sessionReleased)
        block("released");
      else if (invalid) block("unverified", feature.reason);
      else if (!feature.available)
        invalidateQueue({
          generation: state.generation,
          archivedRevokedSince: state.archivedRevokedSince,
        });
      else if (state.blocked)
        publish({
          generation: state.generation,
          archivedRevokedSince: state.archivedRevokedSince,
        });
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
  const local = useMemo(
    () => createQueueReadBoundary(client, selected, authority),
    [client, selected, authority],
  );
  const inherited = parent && parent.client === client && parent.authority === authority;
  useLayoutEffect(() => {
    if (inherited || !client) return;
    const unsubscribe = subscribeSessionInvalidation(client, (id) => {
      if (!id || id === selected) local.invalidateQueue();
    });
    const unsubscribeRevocation = subscribeQueueReadRevocation(client, (id) => {
      if (id === selected) local.invalidateQueue();
    });
    const unsubscribeAuthorityRevocation = subscribeQueueReadAuthorityRevocation(client, (id) => {
      if (id === selected) local.revokeArchivedAuthority();
    });
    return () => {
      unsubscribe();
      unsubscribeRevocation();
      unsubscribeAuthorityRevocation();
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
    archivedRevokedSince: observed.archivedRevokedSince,
    blocked,
    released,
    reason,
    canRetainReleased,
  };
}
