import { AsyncLocalStorage } from "node:async_hooks";
import { lexicalPathIdentity } from "../paths";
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

const firstPageReads = new AsyncLocalStorage<{
  bytes: Map<string, number>;
  unstable: Set<string>;
}>();

/** Count source discovery and ownership reads separately for each first-page request. */
export function withClaudeTranscriptReadCost<T>(cursor: string | null, read: () => T): T {
  return cursor === null
    ? firstPageReads.run({ bytes: new Map(), unstable: new Set() }, read)
    : read();
}

export function chargeClaudeTranscriptRead(file: string): ((bytes: number) => void) | undefined {
  const reads = firstPageReads.getStore()?.bytes;
  if (!reads) return;
  const key = lexicalPathIdentity(file);
  return (bytes) => {
    reads.set(key, (reads.get(key) ?? 0) + bytes);
  };
}

export function claudeTranscriptReadBytes(file: string): number | undefined {
  return firstPageReads.getStore()?.bytes.get(lexicalPathIdentity(file));
}

export function markClaudeTranscriptReadUnstable(file: string): void {
  firstPageReads.getStore()?.unstable.add(lexicalPathIdentity(file));
}

export function claudeTranscriptReadUnstable(file: string): boolean {
  return firstPageReads.getStore()?.unstable.has(lexicalPathIdentity(file)) ?? false;
}
