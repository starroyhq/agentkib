import { useLayoutEffect, useState } from "react";
import { useQueries, type QueryClient } from "@tanstack/react-query";
import { homeKeys } from "@/features/home/home-query";
import {
  desktopReadScope,
  subscribeDesktopReadScope,
  useDesktopReadScope,
} from "./read-state-scope";
import { sortSessions } from "./session-catalog";
import {
  advanceSessionQueryGeneration,
  sessionListOptions,
  withoutCatalogReadScope,
} from "./session-query";

interface CacheScope {
  host: unknown;
  key: string;
}

const cacheScopes = new WeakMap<QueryClient, CacheScope>();

function synchronizeSessionLists(client: QueryClient, host: unknown): CacheScope {
  const key = desktopReadScope().key;
  const old = cacheScopes.get(client);
  if (old && old.host === host && old.key === key) return old;

  const scope = { host, key };
  cacheScopes.set(client, scope);
  const filters = { queryKey: homeKeys.continuationsRoot() };
  if (old) {
    advanceSessionQueryGeneration(client);
    void client.cancelQueries(filters);
    if (old.host !== host) client.removeQueries(filters);
  }
  for (const query of client.getQueryCache().findAll(filters)) {
    const data = query.state.data;
    const list = query.queryKey.length === filters.queryKey.length + 1;
    // Structural sharing would merge the previous reader's activity back in.
    query.setState({
      ...(list && Array.isArray(data) ? { data: data.map(withoutCatalogReadScope) } : {}),
      error: null,
      status: data === undefined ? "pending" : "success",
    });
  }
  // A closed search should read on reopen even if its previous data was fresh.
  // An open observer should reread now. Siblings share the new generation.
  if (old && old.host === host) void client.invalidateQueries(filters, { cancelRefetch: false });
  return scope;
}

export function useWorkspaceSessionLists(client: QueryClient, ids: string[]) {
  const scope = useDesktopReadScope();
  const host = globalThis.window?.desktopConversation ?? globalThis.window?.agentkibDesktop;
  const [cacheScope, setCacheScope] = useState(() => cacheScopes.get(client));
  useLayoutEffect(() => {
    const synchronize = () => setCacheScope(synchronizeSessionLists(client, host));
    const unsubscribe = subscribeDesktopReadScope(synchronize);
    synchronize();
    return unsubscribe;
  }, [client, host]);

  const sameHost = !cacheScope || cacheScope.host === host;
  const sameScope = sameHost && cacheScope?.key === scope.key;
  const lists = useQueries(
    { queries: sameHost ? ids.map((id) => sessionListOptions(client, id)) : [] },
    client,
  );
  const cached = lists.flatMap((query) => query.data ?? []);
  const records = sortSessions(
    !sameScope
      ? cached.map(withoutCatalogReadScope)
      : scope.ready
        ? cached
        : cached.map((row) => (row.readState ? { ...row, readState: undefined } : row)),
  );
  return { scope, host, sameHost, sameScope, lists, records };
}
