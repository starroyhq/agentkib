import { useI18n } from "@/core/useI18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isCancelledError, useMutation, useQueries } from "@tanstack/react-query";
import { api } from "@/core/api";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { homeKeys, useOptionalQueryClient } from "@/features/home/home-query";
import { catalogReadError } from "./catalog-read-error";
import { sortSessions } from "./session-catalog";
import {
  isStaleCatalogRead,
  mergeCatalogSessions,
  withoutCatalogReadScope,
  queuedSessionRead,
  sessionListOptions,
  sessionStatusOptions,
  SESSION_CATALOG_RUNTIME_CHANGED,
  advanceSessionQueryGeneration,
  sessionQueryGeneration,
} from "./session-query";
import {
  desktopReadScope,
  subscribeDesktopReadScope,
  useDesktopReadScope,
} from "./read-state-scope";

const indexContexts = new WeakMap<
  object,
  {
    host: unknown;
    scopeKey: string;
    scanned: Map<string, number>;
  }
>();
const emptySessions: ConversationSessionSummary[] = [];

function isReadFailure(error: unknown): boolean {
  return (
    !!error &&
    !isCancelledError(error) &&
    !(error instanceof DOMException && error.name === "AbortError")
  );
}

export function useSessionCatalog(
  workspaces: WorkspaceSummary[],
  enabled: boolean,
  afterRefresh?: (automatic: boolean) => Promise<unknown>,
  indexEnabled = enabled,
) {
  const { tr } = useI18n();
  const client = useOptionalQueryClient();
  const [runtimeRevision, setRuntimeRevision] = useState(0);
  const scope = useDesktopReadScope();
  const host = globalThis.window?.desktopConversation ?? globalThis.window?.agentkibDesktop;
  const workspaceKey = JSON.stringify([...new Set(workspaces.map(({ id }) => id))].sort());
  const key = JSON.stringify([workspaceKey, scope.key, runtimeRevision]);
  const ids = useMemo(() => JSON.parse(workspaceKey) as string[], [workspaceKey]);
  // Each observer must acknowledge the cache handoff before using its rows.
  const [context, setContext] = useState(() => indexContexts.get(client));
  const sameHost = !context || context.host === host;
  const sameIdentity = context?.scopeKey === scope.key;
  const observedIds = enabled && indexEnabled && sameHost ? ids : [];
  const lists = useQueries(
    {
      queries: observedIds.map((id) => sessionListOptions(client, id)),
    },
    client,
  );
  const cached = lists.flatMap((query) => query.data ?? []);
  const records = sortSessions(sameIdentity ? cached : cached.map(withoutCatalogReadScope));
  const statuses = useQueries(
    { queries: observedIds.map((id) => sessionStatusOptions(client, id)) },
    client,
  );
  const controller = useRef<AbortController | undefined>(undefined);
  const operation = useRef<Promise<void> | undefined>(undefined);
  const [completed, setCompleted] = useState({ key: "", workspaces: new Set<string>() });
  const [snapshot, setSnapshot] = useState(() => ({
    host,
    runtimeRevision,
    indexEnabled,
    scopeKey: scope.key,
    sessions: records,
    usable: records.length > 0,
  }));
  useEffect(() => {
    if (!indexEnabled) {
      advanceSessionQueryGeneration(client);
      controller.current?.abort();
      void client.cancelQueries({ queryKey: homeKeys.continuationsRoot() });
      client.removeQueries({ queryKey: homeKeys.continuationsRoot() });
      indexContexts.delete(client);
      return;
    }
    const observeScope = () => {
      // Scans belong to each observer, even when a sibling reset the cache.
      controller.current?.abort();
      operation.current = undefined;
      const scopeKey = desktopReadScope().key;
      const old = indexContexts.get(client);
      // Only the first subscriber invalidates shared queries. A sibling may
      // already have started reads for the new account.
      if (old && old.host === host && old.scopeKey === scopeKey) {
        setContext(old);
        return;
      }
      const current = {
        host,
        scopeKey,
        scanned: old && old.host === host ? old.scanned : new Map<string, number>(),
      };
      indexContexts.set(client, current);
      if (old) {
        advanceSessionQueryGeneration(client);
        void client.cancelQueries({ queryKey: homeKeys.continuationsRoot() });
        if (old.host !== host) client.removeQueries({ queryKey: homeKeys.continuationsRoot() });
      }
      for (const query of client
        .getQueryCache()
        .findAll({ queryKey: homeKeys.continuationsRoot() })) {
        const data = query.state.data;
        // setData runs structural sharing against the old reader's values and
        // restores its activity time. Reset only list data, not status queries.
        const list = query.queryKey.length === homeKeys.continuationsRoot().length + 1;
        query.setState({
          ...(list && Array.isArray(data) ? { data: data.map(withoutCatalogReadScope) } : {}),
          error: null,
          status: data === undefined ? "pending" : "success",
        });
      }
      setContext(current);
    };
    observeScope();
    const stopScope = subscribeDesktopReadScope(observeScope);
    const resetRuntime = () => {
      advanceSessionQueryGeneration(client);
      controller.current?.abort();
      operation.current = undefined;
      indexContexts.get(client)?.scanned.clear();
      void client.cancelQueries({ queryKey: homeKeys.continuationsRoot() });
      for (const query of client
        .getQueryCache()
        .findAll({ queryKey: homeKeys.continuationsRoot() }))
        query.reset();
      client.removeQueries({ queryKey: homeKeys.continuationsRoot() });
      setRuntimeRevision((value) => value + 1);
    };
    window.addEventListener(SESSION_CATALOG_RUNTIME_CHANGED, resetRuntime);
    return () => {
      stopScope();
      window.removeEventListener(SESSION_CATALOG_RUNTIME_CHANGED, resetRuntime);
    };
  }, [client, host, indexEnabled]);
  // Scanning updates the persistent index. Keep it a mutation, separate from
  // the read-only queries shared with search and the home page.
  const performSync = useCallback(
    async ({
      signal,
      force,
      initial,
      key,
      skipCatalogRead,
    }: {
      signal: AbortSignal;
      force: boolean;
      initial: boolean;
      key: string;
      skipCatalogRead?: boolean;
    }) => {
      if (initial)
        await Promise.allSettled(
          ids.flatMap((id) => [
            client.fetchQuery({ ...sessionListOptions(client, id), staleTime: 0 }),
            client.fetchQuery({ ...sessionStatusOptions(client, id), staleTime: 0 }),
          ]),
        );
      signal.throwIfAborted();
      const errors: Record<string, unknown> = {};
      const recordFailure = (id: string, error: unknown) => {
        if (!signal.aborted && isReadFailure(error)) errors[id] = error;
      };
      const completeWorkspace = (id: string) => {
        setCompleted((current) => ({
          key,
          workspaces: new Set([...(current.key === key ? current.workspaces : []), id]),
        }));
      };
      await Promise.all(
        ids.map(async (id) => {
          const lastScan = indexContexts.get(client)?.scanned.get(id);
          if (initial && lastScan && Date.now() - lastScan < 30_000) {
            completeWorkspace(id);
            return;
          }
          try {
            const sessions = await queuedSessionRead(
              client,
              `scan:${sessionQueryGeneration(client)}:${id}:${force}`,
              signal,
              () => {
                // Re-entering or changing account must not admit the same long
                // scan again; the explicit forced refresh remains available.
                indexContexts.get(client)?.scanned.set(id, Date.now());
                return api.refreshWorkspaceSessions(id, force);
              },
            );
            signal.throwIfAborted();
            await client.cancelQueries({ queryKey: homeKeys.continuations(id), exact: true });
            signal.throwIfAborted();
            completeWorkspace(id);
            client.setQueryData(
              homeKeys.continuations(id),
              (previous: typeof sessions | undefined) =>
                mergeCatalogSessions(previous ?? [], sessions),
            );
            indexContexts.get(client)?.scanned.set(id, Date.now());
          } catch (error) {
            if (!signal.aborted && isStaleCatalogRead(error)) {
              try {
                await client.fetchQuery({ ...sessionListOptions(client, id), staleTime: 0 });
                signal.throwIfAborted();
                completeWorkspace(id);
              } catch (readError) {
                recordFailure(id, readError);
              }
            } else recordFailure(id, error);
          }
          if (signal.aborted) return;
          try {
            await client.fetchQuery({ ...sessionStatusOptions(client, id), staleTime: 0 });
          } catch (error) {
            recordFailure(id, error);
          }
        }),
      );
      signal.throwIfAborted();
      // Workspace queries and catalog events publish interim changes while scanning.
      if (!skipCatalogRead) await afterRefresh?.(!force);
      signal.throwIfAborted();
      return errors;
    },
    [ids, client, afterRefresh],
  );
  const sync = useMutation(
    {
      networkMode: "always",
      mutationFn: ({
        request,
      }: {
        request: Promise<Record<string, unknown>>;
        signal: AbortSignal;
        key: string;
        initial: boolean;
      }) => request,
    },
    client,
  );
  const mutateAsync = sync.mutateAsync;
  useEffect(() => {
    const current = new AbortController();
    controller.current = current;
    if (enabled && indexEnabled && ids.length) {
      const task = mutateAsync({
        signal: current.signal,
        key,
        initial: true,
        request: performSync({ signal: current.signal, force: false, initial: true, key }),
      }).then(
        () => {},
        () => {},
      );
      operation.current = task;
      void task.finally(() => {
        if (operation.current === task) operation.current = undefined;
      });
    }
    return () => {
      current.abort();
      operation.current = undefined;
    };
  }, [enabled, indexEnabled, host, ids, key, mutateAsync, performSync]);
  const errors: Record<string, string> = {};
  let errorUpdatedAt = 0;
  for (const [index, id] of observedIds.entries()) {
    const failure = [
      {
        error: sync.variables?.key === key && !sync.isPending ? sync.data?.[id] : undefined,
        at: sync.submittedAt,
      },
      ...(sameIdentity
        ? [statuses[index], lists[index]].map((query) => ({
            error: query?.error,
            at: query?.errorUpdatedAt ?? 0,
          }))
        : []),
    ].find(({ error }) => isReadFailure(error));
    if (failure) {
      const { error, at } = failure;
      errors[id] = catalogReadError(error, tr);
      errorUpdatedAt = Math.max(errorUpdatedAt, at);
    }
  }
  const startRefresh = useCallback(
    (force = true, skipCatalogRead = false): Promise<void> => {
      if (
        !enabled ||
        !indexEnabled ||
        !ids.length ||
        !controller.current ||
        controller.current.signal.aborted
      )
        return Promise.resolve();
      if (operation.current) return operation.current;
      setCompleted({ key, workspaces: new Set() });
      const task = mutateAsync({
        signal: controller.current.signal,
        key,
        initial: false,
        request: performSync({
          signal: controller.current.signal,
          force,
          initial: false,
          key,
          skipCatalogRead,
        }),
      }).then(
        () => {},
        () => {},
      );
      operation.current = task;
      void task.finally(() => {
        if (operation.current === task) operation.current = undefined;
      });
      return task;
    },
    [enabled, indexEnabled, ids, key, mutateAsync, performSync],
  );
  const refresh = useCallback(
    (skipCatalogRead = false) => startRefresh(true, skipCatalogRead),
    [startRefresh],
  );
  const refreshInBackground = useCallback(() => startRefresh(false), [startRefresh]);
  const indexStatuses = statuses.flatMap((query) => query.data ?? []);
  const incompleteSources = indexStatuses
    .filter((status) => status.freshness !== "fresh")
    .map((status) => ({ workspaceId: status.workspace_id, agent: status.agent }));
  const sameSnapshot =
    snapshot.host === host &&
    snapshot.runtimeRevision === runtimeRevision &&
    snapshot.indexEnabled &&
    indexEnabled;
  // A partial read retains private rows outside the shared query cache.
  // Both merges must start from the same reader's baseline.
  const baseline = !sameSnapshot
    ? emptySessions
    : snapshot.scopeKey === scope.key
      ? snapshot.sessions
      : snapshot.sessions.map(withoutCatalogReadScope);
  const retained = baseline.every((session) => ids.includes(session.workspace_id))
    ? baseline
    : baseline.filter((session) => ids.includes(session.workspace_id));
  const pendingSources = retained
    .filter(
      (session) =>
        completed.key !== key ||
        !completed.workspaces.has(session.workspace_id) ||
        !!errors[session.workspace_id],
    )
    .map((session) => ({ workspaceId: session.workspace_id, agent: session.agent }));
  const projected =
    !enabled && sameSnapshot
      ? retained
      : indexEnabled && sameHost
        ? mergeCatalogSessions(retained, records, [...incompleteSources, ...pendingSources])
        : emptySessions;
  const safeSessions = mergeCatalogSessions(
    baseline,
    projected.map((session) =>
      (scope.ready && sameIdentity) || !session.readState
        ? session
        : { ...session, readState: undefined },
    ),
  );
  const trustedUsable =
    indexEnabled &&
    sameHost &&
    (safeSessions.length > 0 ||
      (lists.length === ids.length &&
        lists.every((query) => query.data !== undefined) &&
        statuses.length === ids.length &&
        statuses.every((query) => query.data !== undefined) &&
        Object.keys(errors).length === 0 &&
        incompleteSources.length === 0) ||
      (sameSnapshot && snapshot.usable));
  if (
    snapshot.host !== host ||
    snapshot.runtimeRevision !== runtimeRevision ||
    snapshot.indexEnabled !== indexEnabled ||
    snapshot.scopeKey !== scope.key ||
    snapshot.sessions !== safeSessions ||
    snapshot.usable !== trustedUsable
  )
    setSnapshot({
      host,
      runtimeRevision,
      indexEnabled,
      scopeKey: scope.key,
      sessions: safeSessions,
      usable: trustedUsable,
    });
  const sessions = enabled && indexEnabled ? safeSessions : emptySessions;
  const usable = !enabled || !indexEnabled || !ids.length || trustedUsable;
  const ready =
    !enabled ||
    !indexEnabled ||
    !ids.length ||
    (usable &&
      sync.variables?.key === key &&
      !sync.variables.signal.aborted &&
      !sync.isPending &&
      (sync.isSuccess || sync.isError));
  return {
    sessions,
    statuses: indexStatuses,
    errors,
    errorUpdatedAt,
    loading: enabled && !usable && lists.some((query) => query.isPending && query.isFetching),
    refreshing: enabled && sync.variables?.key === key && sync.isPending,
    usable,
    ready,
    complete: ready && Object.keys(errors).length === 0 && incompleteSources.length === 0,
    incompleteSources,
    refresh,
    refreshInBackground,
  };
}
