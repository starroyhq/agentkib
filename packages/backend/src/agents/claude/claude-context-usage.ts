import { closeSync, fstatSync, lstatSync, readSync } from "node:fs";
import {
  observeClaudeTranscriptDescriptor,
  observeClaudeTranscriptOpening,
  openObservedClaudeTranscript,
  sampleClaudeTranscriptPath,
} from "../../sessions/claude-source-observation";
import type { ContextUsage } from "../../context-usage";
import {
  normalizeObservedPermissionMode,
  type ClaudeObservedPermissionMode,
} from "./claude-managed-runner";

import type { SessionReaders } from "../../session-readers";
import type { BackendStore } from "../../store";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeContinuationOptions } from "./claude-continuation-options";

const TAIL_BYTES = 128 * 1024;
const SETTINGS_TAIL_BYTES = 2 * 1024 * 1024;
const EXTENDED_TAIL_BYTES = 4 * 1024 * 1024;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const unavailable = (): ContextUsage => ({ available: false, state: "unavailable" });
export type ClaudeTranscriptObservation = {
  usage: ContextUsage;
  model?: string;
  permissionMode?: ClaudeObservedPermissionMode | null;
};
const cachedReports = new Map<
  string,
  { version: string; bytes: number; observation: ClaudeTranscriptObservation }
>();
const copy = ({
  usage,
  model,
  permissionMode,
}: ClaudeTranscriptObservation): ClaudeTranscriptObservation => ({
  usage: { ...usage },
  ...(model ? { model } : {}),
  ...(permissionMode !== undefined ? { permissionMode } : {}),
});

/** Read recent display metadata from a verified Claude transcript without restoring the session. */
export function readClaudeTranscriptObservation(
  transcript: string,
  nativeId: string,
  searchEarlier: boolean | "terminal-usage" = false,
): ClaudeTranscriptObservation {
  // Terminal resume can append several large metadata records after the last
  // compaction without reporting newer usage. Keep normal reads on the small tail.
  const limit =
    searchEarlier === "terminal-usage"
      ? EXTENDED_TAIL_BYTES
      : searchEarlier
        ? SETTINGS_TAIL_BYTES
        : TAIL_BYTES;
  return readClaudeTranscriptTail(transcript, nativeId, limit);
}

/** The last reported model can outlive a worker and any staged next-turn selection. */
export function readClaudeTranscriptModel(transcript: string, nativeId: string) {
  return (
    readClaudeTranscriptTail(transcript, nativeId, SETTINGS_TAIL_BYTES, true).model ??
    readClaudeTranscriptTail(transcript, nativeId, EXTENDED_TAIL_BYTES, true).model
  );
}

function readClaudeTranscriptTail(
  transcript: string,
  nativeId: string,
  limit: number,
  modelOnly = false,
): ClaudeTranscriptObservation {
  let fd: number | undefined;
  const missing = { usage: unavailable() };
  const samplePath = () =>
    sampleClaudeTranscriptPath(transcript, () => lstatSync(transcript, { bigint: true }));
  try {
    const metadata = samplePath();
    if (!metadata.isFile() || metadata.isSymbolicLink()) return missing;
    // Searching farther back for identity must not change the context usage read budget.
    const key = `${nativeId}\0${transcript}${modelOnly ? "\0model" : ""}`;
    const version = [
      metadata.dev,
      metadata.ino,
      metadata.size,
      metadata.mtimeNs,
      metadata.ctimeNs,
    ].join(":");
    const bytes = Math.min(Number(metadata.size), limit);
    const cached = cachedReports.get(key);
    if (
      cached?.version === version &&
      (cached.bytes >= bytes ||
        (cached.observation.model &&
          cached.observation.usage.available &&
          cached.observation.permissionMode !== undefined))
    )
      return copy(cached.observation);
    const descriptor = openObservedClaudeTranscript(transcript);
    fd = descriptor;
    const sampleDescriptor = () => {
      const stat = fstatSync(descriptor, { bigint: true });
      observeClaudeTranscriptDescriptor(transcript, stat);
      return stat;
    };
    const before = sampleDescriptor();
    if (!before.isFile() || before.ino !== metadata.ino || before.dev !== metadata.dev)
      return missing;
    const size = Number(before.size);
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.allocUnsafe(size - start);
    const observeOpening =
      start === 0 ? observeClaudeTranscriptOpening(transcript, before) : undefined;
    let filled = 0;
    while (filled < buffer.length) {
      const size = readSync(fd, buffer, filled, buffer.length - filled, start + filled);
      if (!size) break;
      observeOpening?.(filled, buffer.subarray(filled, filled + size));
      filled += size;
    }
    const after = sampleDescriptor();
    const current = samplePath();
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.ino !== before.ino ||
      current.dev !== before.dev ||
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs ||
      current.size !== after.size ||
      current.mtimeNs !== after.mtimeNs ||
      current.ctimeNs !== after.ctimeNs ||
      filled !== buffer.length
    )
      return missing;
    const tail = buffer.subarray(0, filled);
    const first = start > 0 ? tail.indexOf(10) + 1 : 0;
    const observation =
      start > 0 && first === 0
        ? missing
        : observeClaudeTranscript(tail.subarray(first).toString("utf8"), nativeId);
    if (
      before.size === metadata.size &&
      before.mtimeNs === metadata.mtimeNs &&
      before.ctimeNs === metadata.ctimeNs &&
      after.size === before.size &&
      after.mtimeNs === before.mtimeNs &&
      after.ctimeNs === before.ctimeNs
    ) {
      if (cachedReports.size >= 256) cachedReports.delete(cachedReports.keys().next().value!);
      cachedReports.set(key, { version, bytes, observation });
    }
    return copy(observation);
  } catch {
    // Usage is optional display metadata; a failed read never changes execution eligibility.
    return missing;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function observeClaudeTranscript(text: string, nativeId: string): ClaudeTranscriptObservation {
  let latest:
    | { model?: string; usedTokens: number; updatedAt?: string; afterCompaction?: true }
    | undefined;
  let lastModel: string | undefined;
  let permissionMode: ClaudeObservedPermissionMode | null | undefined;
  const windows = new Map<string, number>();
  for (const line of text.split("\n")) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      !object(row) ||
      (row.sessionId ?? row.session_id) !== nativeId ||
      (row.sessionId !== undefined && row.sessionId !== nativeId) ||
      (row.session_id !== undefined && row.session_id !== nativeId) ||
      row.isSidechain === true ||
      (row.parent_tool_use_id !== undefined && row.parent_tool_use_id !== null)
    )
      continue;
    if (row.type === "permission-mode") {
      // Native last-wins session state; user-message snapshots and global defaults are not current modes.
      permissionMode = normalizeObservedPermissionMode(row.permissionMode);
      continue;
    }
    if (row.type === "system" && row.subtype === "compact_boundary") {
      // Claude can record the resulting occupancy on the boundary itself. Older
      // versions only recorded preTokens, which cannot describe this context.
      const usedTokens = object(row.compactMetadata) ? row.compactMetadata.postTokens : undefined;
      latest = count(usedTokens)
        ? {
            usedTokens,
            model: lastModel,
            updatedAt: reportTime(row.timestamp),
            afterCompaction: true,
          }
        : undefined;
      windows.clear();
      continue;
    }
    if (row.type === "result" && object(row.modelUsage)) {
      for (const [model, usage] of Object.entries(row.modelUsage)) {
        if (object(usage) && count(usage.contextWindow) && usage.contextWindow > 0)
          windows.set(model, usage.contextWindow);
      }
      continue;
    }
    if (row.type !== "assistant" || row.isCompactSummary === true || !object(row.message)) continue;
    const message = row.message;
    if (
      typeof message.model !== "string" ||
      !message.model ||
      message.model === "<synthetic>" ||
      message.model.length > 128
    )
      continue;
    if (lastModel !== message.model) latest = undefined;
    lastModel = message.model;
    if (!object(message.usage)) continue;
    let usage = message.usage;
    if (Array.isArray(usage.iterations) && usage.iterations.length) {
      const last = [...usage.iterations]
        .reverse()
        .find(
          (item) => object(item) && !["advisor_message", "compaction"].includes(String(item.type)),
        );
      if (!object(last) || !["message", "fallback_message"].includes(String(last.type))) continue;
      usage = last;
    }
    const input = usage.input_tokens;
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheCreation = usage.cache_creation_input_tokens ?? 0;
    if (
      !count(input) ||
      !count(cacheRead) ||
      !count(cacheCreation) ||
      !count(input + cacheRead + cacheCreation)
    ) {
      latest = undefined;
      continue;
    }
    latest = {
      model: message.model,
      usedTokens: input + cacheRead + cacheCreation,
      updatedAt: reportTime(row.timestamp),
    };
  }
  const model = {
    ...(lastModel ? { model: lastModel } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
  };
  if (!latest) return { ...model, usage: unavailable() };
  const contextWindow = latest.model ? windows.get(latest.model) : undefined;
  return {
    ...model,
    usage: {
      available: true,
      state: "stale",
      historical: true,
      usedTokens: latest.usedTokens,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(latest.afterCompaction
        ? { reason: "claude-post-compaction-usage" }
        : contextWindow === undefined
          ? { reason: "model-context-window-unavailable" }
          : {}),
      ...(latest.updatedAt ? { updatedAt: latest.updatedAt } : {}),
    },
  };
}

function reportTime(value: unknown) {
  const date = typeof value === "string" ? new Date(value) : undefined;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** Native result usage is aggregate consumption, unlike the live context occupancy report. */
export function claudeTurnTokens(usage: Record<string, unknown> | null): number | null {
  if (
    !usage ||
    !Number.isSafeInteger(usage.input_tokens) ||
    !Number.isSafeInteger(usage.output_tokens)
  )
    return null;
  let total = 0;
  for (const key of [
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
  ]) {
    const value = usage[key] ?? 0;
    if (!Number.isSafeInteger(value) || Number(value) < 0) return null;
    total += Number(value);
  }
  return Number.isSafeInteger(total) ? total : null;
}

export function claudeSavedHistoryIdentity(
  store: BackendStore,
  id: string,
  record?: ClaudeRecord | null,
) {
  const indexed = store.sessions.get(id);
  const indexedIdentity = indexed
    ? [
        indexed.agent,
        indexed.workspace_id,
        indexed.sidechain,
        store.workspacePath(indexed.workspace_id),
      ]
    : null;
  const identity: unknown[] = record
    ? [
        record.createdAt,
        record.nativeId,
        record.workspaceId,
        record.workspace,
        record.home,
        record.fresh,
      ]
    : [];
  return { indexedIdentity, identity };
}

export function bindClaudeSavedTranscriptReads(
  sessions: () => SessionReaders,
  retainedUsage: ClaudeContinuationOptions["retainedTerminalUsage"],
) {
  return {
    observation(
      id: string,
      options: {
        source?: ReturnType<SessionReaders["verifiedClaudeReadSource"]>;
        searchEarlier?: boolean;
      } = {},
    ) {
      try {
        const read = (source: ReturnType<SessionReaders["verifiedClaudeReadSource"]>) => {
          const observation = readClaudeTranscriptObservation(
            source.transcript,
            source.nativeId,
            options.searchEarlier,
          );
          const retained = retainedUsage?.(id, source, observation, () =>
            readClaudeTranscriptObservation(source.transcript, source.nativeId, "terminal-usage"),
          );
          return retained ? { ...observation, usage: retained } : observation;
        };
        return options.source
          ? read(options.source)
          : sessions().withVerifiedClaudeReadSource(id, read);
      } catch {
        return { usage: { available: false, state: "unavailable" as const }, model: undefined };
      }
    },
    model(id: string) {
      try {
        return sessions().withVerifiedClaudeReadSource(id, (source) =>
          readClaudeTranscriptModel(source.transcript, source.nativeId),
        );
      } catch {
        // A missing display observation does not fail the settings read.
        return undefined;
      }
    },
  };
}
