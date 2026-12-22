import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  ApiError,
  REMOTE_ERROR_CODES,
  type Access,
  type ConversationSessionSummary,
  type Live,
  type SessionCapabilities,
  type WebClient,
} from "@agentkib/web-client";
import { capabilityAccessBinding } from "../../use-session-capabilities";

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

export function isQueueAuthorityFailure(error: unknown) {
  return (
    error instanceof ApiError &&
    (error.status === 401 ||
      error.status === 403 ||
      error.code === REMOTE_ERROR_CODES.accessChanged ||
      error.code === REMOTE_ERROR_CODES.sessionUnavailable ||
      error.code === REMOTE_ERROR_CODES.codexHomeChanged ||
      error.reason === REMOTE_ERROR_CODES.codexHomeChanged ||
      error.code === REMOTE_ERROR_CODES.codexHomeUnavailable ||
      error.reason === REMOTE_ERROR_CODES.codexHomeUnavailable)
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

function createQueueReadBoundary(client: WebClient, authority: string) {
  type Release = { capabilities?: SessionCapabilities };
  let release: Release | undefined;
  let generation = 0;
  const listeners = new Set<() => void>();
  const publish = (next?: Release) => {
    release = next;
    for (const listener of listeners) listener();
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
    getRelease: () => release,
    getGeneration: () => generation,
    markReleased(capabilities?: SessionCapabilities) {
      if (release) return;
      generation += 1;
      publish({ capabilities });
    },
    observeReadable(capabilities: SessionCapabilities) {
      if (release && release.capabilities !== capabilities) publish();
    },
  };
}

export const QueueReadBoundary = createContext<ReturnType<typeof createQueueReadBoundary> | null>(
  null,
);

export function useQueueReadBoundary(source: QueueSource) {
  const { client } = source;
  const authority = queueAuthority(source);
  return useMemo(() => createQueueReadBoundary(client, authority), [client, authority]);
}

// Both queue surfaces and the status probe share a refusal before the next capability read.
export function useQueueReadAccess(source: QueueSource, permitted: boolean) {
  const parent = useContext(QueueReadBoundary);
  const local = useQueueReadBoundary(source);
  const scope =
    parent?.client === local.client && parent.authority === local.authority ? parent : local;
  const observed = useSyncExternalStore(scope.subscribe, scope.getRelease, scope.getRelease);
  const { capabilities, live, selected } = source;
  const runtime = live?.sessionId === selected ? live.runtimeBootId : undefined;
  const verified =
    capabilities?.sessionId === selected &&
    (!runtime || !capabilities.runtimeBootId || capabilities.runtimeBootId === runtime)
      ? capabilities
      : undefined;
  const feature = verified?.features["queue-list"];
  const projectedRelease =
    feature?.available === false && feature.reason === REMOTE_ERROR_CODES.sessionReleased;
  const latestCapabilities = useRef(verified);
  useLayoutEffect(() => {
    latestCapabilities.current = verified;
  }, [verified]);
  const markReleased = useCallback(() => {
    if (permitted) scope.markReleased(latestCapabilities.current);
  }, [permitted, scope]);
  useLayoutEffect(() => {
    if (!permitted || !verified) return;
    if (projectedRelease) markReleased();
    else if (feature?.available === true) scope.observeReadable(verified);
  }, [feature?.available, markReleased, permitted, projectedRelease, scope, verified]);

  const released = permitted && (projectedRelease || observed !== undefined);
  const canRetainReleased =
    released && !!verified && (projectedRelease || feature?.available === true);
  return { scope, generation: scope.getGeneration(), released, canRetainReleased, markReleased };
}
