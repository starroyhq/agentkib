import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionReaders } from "../session-readers";
import type { NativeSession } from "../session-store";

export type ClaudeReadSource = {
  workspaceId: string;
  workspace: string;
  directoryMissing: boolean;
  nativeId: string;
  transcript: string;
  native: NativeSession;
};

type Lookup = { source: ClaudeReadSource } | { error: unknown };
type Sources = Map<SessionReaders, Map<string, Lookup>>;
const scope = new AsyncLocalStorage<{ sources?: Sources }>();

/** Share read-side identity only within one Worker list. Controls still resolve fresh evidence. */
export function withClaudeReadSources<T>(read: () => Promise<T>): Promise<T> {
  const active: { sources?: Sources } = { sources: new Map() };
  return scope.run(active, async () => {
    try {
      return await read();
    } finally {
      active.sources = undefined;
    }
  });
}

export function readClaudeSourceInScope(
  reader: SessionReaders,
  id: string,
  locate: () => ClaudeReadSource,
): ClaudeReadSource {
  const sources = scope.getStore()?.sources;
  if (!sources) return locate();
  let sessions = sources.get(reader);
  if (!sessions) sources.set(reader, (sessions = new Map()));
  const prior = sessions.get(id);
  if (prior) {
    if ("source" in prior) return prior.source;
    throw prior.error;
  }
  try {
    const source = locate();
    sessions.set(id, { source });
    return source;
  } catch (error) {
    sessions.set(id, { error });
    throw error;
  }
}
