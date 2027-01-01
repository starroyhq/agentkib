import { AsyncLocalStorage } from "node:async_hooks";
import { lexicalPathIdentity } from "../paths";
import { SESSION_LOG_APPEND_PROBE_BUDGET } from "../session-log-reader";
import { CLAUDE_SOURCE_HEAD_BYTES } from "./claude-source-observation";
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

type DirectoryScanProgress =
  | { state: "early" | "complete"; version: string }
  | { state: "unstable" };

type TranscriptReadCost = { bytes: number; directory?: DirectoryScanProgress };

const transcriptReads = new AsyncLocalStorage<{
  firstPage: boolean;
  paths: Map<string, TranscriptReadCost>;
}>();

export const CLAUDE_FIRST_PAGE_BODY_BYTES = 4000 * 1024;
export const CLAUDE_OWNER_HEADER_BYTES = 256 * 1024;
// Rebinding reserves another opening witness and one pair of append probes.
export const CLAUDE_SOURCE_REOPEN_READ_BUDGET =
  CLAUDE_SOURCE_HEAD_BYTES + SESSION_LOG_APPEND_PROBE_BUDGET;

/** Track directory scans per request and charge synchronous reads to the first page. */
export function withClaudeTranscriptReadCost<T>(cursor: string | null, read: () => T): T {
  return transcriptReads.run({ firstPage: cursor === null, paths: new Map() }, read);
}

export function claudeTranscriptReadCost(file: string): TranscriptReadCost | undefined {
  const paths = transcriptReads.getStore()?.paths;
  if (!paths) return;
  const key = lexicalPathIdentity(file);
  let cost = paths.get(key);
  if (!cost) paths.set(key, (cost = { bytes: 0 }));
  return cost;
}

export function chargeClaudeTranscriptRead(file: string): ((bytes: number) => void) | undefined {
  if (!transcriptReads.getStore()?.firstPage) return;
  const cost = claudeTranscriptReadCost(file)!;
  return (bytes) => {
    cost.bytes += bytes;
  };
}

export function claudeTranscriptReadBytes(file: string): number | undefined {
  return transcriptReads.getStore()?.paths.get(lexicalPathIdentity(file))?.bytes;
}

export function claudeTranscriptReadUnstable(file: string): boolean {
  return (
    transcriptReads.getStore()?.paths.get(lexicalPathIdentity(file))?.directory?.state ===
    "unstable"
  );
}
