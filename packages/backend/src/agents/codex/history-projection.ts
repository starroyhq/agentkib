import { REMOTE_ERROR_CODES as errors } from "@agentkib/runtime-protocol";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { within } from "../../files";
import { isReparseOrSymlink } from "../../native-files";
import { pathIdentity } from "../../paths";
import { isSessionLogVersion, openSessionLog, sessionLogIdentity } from "../../session-log-reader";
import { MAX_PAGE_BYTES, type ConversationEventPage } from "../../session-events";
import { SessionPaging } from "../../session-paging";
import {
  buildHistoryProjection,
  historyProjectionCache,
  HistoryProjectionCursors,
  historyProjectionPage,
  projectionFingerprint,
  type ProjectionRequest,
} from "../../session-history-projection";
import { historyProjectionLocation } from "../../session-history-projection-location";
import { currentTask } from "../../task-executor";
import { projectWorkerReports } from "../../worker-report-ledger";
import { codexRollouts, resolveRollout } from "./codex-rollout-files";
import { CodexProjectionRecords, rolloutRecord } from "./history-projection-records";

type Source = {
  transcript: string;
  nativeId: string;
  workspace: string;
  workspaceId: string;
  cwd?: string;
  secret: string;
  dataDir?: string;
};

const scanSlice = 16 * 1024 * 1024;
const maxFileBytes = 128 * 1024 * 1024;
const maxRecords = 100_000;
const maxProjectedEvents = 20_000;

async function nativeStat(file: string) {
  const result = await lstat(file, { bigint: true }).catch(() => undefined);
  if (!result?.isFile() || isReparseOrSymlink(file, result))
    throw new Error(errors.historySourceStale);
  return result;
}

async function rolloutEvidence(file: string, source: Source) {
  const reader = await openSessionLog(file);
  const context = { workspace: source.workspace, cwd: source.cwd ?? source.workspace };
  let records = new CodexProjectionRecords(context);
  const rowEvidence: [offset: number, fingerprint: string][] = [];
  const nativeRows = new Map<number, number>();
  const namedOffsets = new Map<string, number>();
  let position = 0;
  let count = 0;
  let branch = 0;
  let partial = false;
  let tail = Buffer.alloc(0);
  let lineageProven = false;
  const task = currentTask();
  const markUnproven = (offset: number, bytes: Buffer) => {
    branch = offset;
    partial = true;
    records = new CodexProjectionRecords(context);
    rowEvidence.splice(0, rowEvidence.length, [
      offset,
      createHash("sha256").update(bytes).digest("base64url"),
    ]);
    nativeRows.clear();
    namedOffsets.clear();
  };
  try {
    const length = Number(reader.opened.size);
    if (length > maxFileBytes) throw new Error(errors.historyProjectionUnavailable);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (position < length) {
      task?.checkpoint();
      const part = Buffer.allocUnsafe(Math.min(scanSlice, length - position));
      for (let filled = 0; filled < part.length;) {
        const read = await reader.readCurrent(
          part,
          filled,
          part.length - filled,
          position + filled,
        );
        if (!read.bytesRead) throw new Error(errors.historySourceStale);
        filled += read.bytesRead;
      }
      const chunk = tail.length ? Buffer.concat([tail, part]) : part;
      const base = position - tail.length;
      position += part.length;
      let start = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        const bytes = chunk.subarray(start, end);
        const offset = base + start;
        start = end + 1;
        if (++count > maxRecords) throw new Error(errors.historyProjectionUnavailable);
        if (count % 512 === 0) task?.checkpoint();
        if (bytes.length === 0 && !lineageProven) throw new Error(errors.historySourceStale);
        let row;
        try {
          row = bytes.length === 0 ? {} : rolloutRecord(JSON.parse(decoder.decode(bytes)));
        } catch {
          // A damaged record may hide a rollback marker. Withhold its unverified prefix.
          if (!lineageProven) throw new Error(errors.historySourceStale);
          markUnproven(offset, bytes);
          continue;
        }
        const payload = rolloutRecord(row?.payload);
        if (!lineageProven) {
          if (
            row?.type !== "session_meta" ||
            typeof payload?.id !== "string" ||
            payload.id.toLowerCase() !== source.nativeId.toLowerCase() ||
            typeof payload.cwd !== "string" ||
            !path.isAbsolute(payload.cwd) ||
            (source.cwd
              ? pathIdentity(payload.cwd) !== pathIdentity(source.cwd)
              : !within(payload.cwd, source.workspace))
          )
            throw new Error(errors.historySourceStale);
          lineageProven = true;
        }
        if (!row) {
          markUnproven(offset, bytes);
          continue;
        }
        if (row.type === "event_msg" && payload?.type === "thread_rolled_back") {
          // The native rollback counts user boundaries, not completed tasks.
          // Expose the proven suffix until the ordinary reader shares that proof.
          markUnproven(offset, bytes);
          continue;
        }
        rowEvidence.push([offset, createHash("sha256").update(bytes).digest("base64url")]);
        if (!["response_item", "event_msg"].includes(String(row.type))) continue;
        nativeRows.set(offset, rowEvidence.length);
        if (row.type === "event_msg" && payload?.type === "item_completed") {
          const item = rolloutRecord(payload.item);
          if (typeof item?.id === "string" && Buffer.byteLength(item.id) <= 200) {
            const kind = item.type === "ContextCompaction" ? "codex-compaction" : "codex-item";
            namedOffsets.set(`${kind}:${item.id}`, offset);
          }
        }
        if (
          row.type === "event_msg" &&
          (payload?.type === "task_complete" || payload?.type === "turn_aborted") &&
          typeof payload.turn_id === "string"
        ) {
          namedOffsets.set(`codex-turn-end:${payload.turn_id}`, offset);
          namedOffsets.set(`codex-turn-error:${payload.turn_id}`, offset);
        }
        records.observe(row, offset);
      }
      tail = chunk.subarray(start);
      if (tail.length > scanSlice) throw new Error(errors.historyProjectionUnavailable);
      await setImmediate();
    }
    if (!lineageProven) throw new Error(errors.historySourceStale);
    if (!(await isSessionLogVersion(file, reader.opened)))
      throw new Error(errors.historySourceStale);
    return {
      branch,
      context,
      records,
      evidence: rowEvidence,
      partial: partial || tail.length > 0,
      stat: reader.opened,
      row(id: string) {
        const numeric = /^(?:event-|tool-|codex-compaction-at:)(\d+)(?:-\d+)?$/.exec(id);
        const offset = numeric ? Number(numeric[1]) : namedOffsets.get(id);
        return offset === undefined ? undefined : nativeRows.get(offset);
      },
    };
  } finally {
    await reader.close();
  }
}

type Jump = { cursor: string; limit: number };

async function readSnapshot(source: Source, sessionId: string, jump?: Jump) {
  const original = resolveRollout(source.transcript);
  const native = await nativeStat(original);
  const file = await codexRollouts.plain(original, currentTask()?.signal);
  const rollout = await rolloutEvidence(file, source);
  const binding = JSON.stringify([
    "codex",
    original,
    sessionLogIdentity(native),
    native.birthtimeNs.toString(),
    source.nativeId,
    source.workspace,
    source.workspaceId,
    source.cwd,
    sessionId,
    rollout.branch,
  ]);
  const cursors = new HistoryProjectionCursors(source.secret, binding);
  const end = jump && cursors.readJump(jump.cursor, rollout.evidence);
  const pager = new SessionPaging();
  const imageScope = JSON.stringify(["codex", source.nativeId, source.workspace]);
  const budget = { remainingBytes: maxFileBytes };
  const slices: ConversationEventPage["events"][] = [];
  const warnings = new Set<string>();
  let offset: string | null = null;
  let totalBytes = 0;
  let eventCount = 0;
  let partial = rollout.partial;
  try {
    do {
      currentTask()?.checkpoint();
      const page = await pager.readTranscript(
        file,
        offset,
        100,
        "codex",
        rollout.context,
        true,
        imageScope,
        budget,
      );
      for (const warning of page.warnings) warnings.add(warning);
      offset = page.next_cursor;
      const events = page.events.filter((event) => {
        const row = rollout.row(event.id);
        return row !== undefined && (end === undefined || row <= end);
      });
      for (const event of events) {
        eventCount++;
        totalBytes += Buffer.byteLength(JSON.stringify(event));
      }
      slices.push(events);
    } while (
      offset &&
      budget.remainingBytes > 0 &&
      eventCount < (jump ? jump.limit + 1 : maxProjectedEvents) &&
      totalBytes < (jump ? MAX_PAGE_BYTES + 1 : scanSlice)
    );
  } finally {
    pager.clear();
  }
  partial ||= !!offset || warnings.size > 0;
  if (
    !(await isSessionLogVersion(file, rollout.stat)) ||
    !(await isSessionLogVersion(original, native)) ||
    resolveRollout(source.transcript) !== original
  )
    throw new Error(errors.historySourceStale);
  const events = slices.reverse().flat();
  if (end !== undefined && !events.some((event) => rollout.row(event.id) === end))
    throw new Error(errors.historySourceStale);
  return {
    events,
    evidence: rollout.evidence,
    row: rollout.row,
    partial,
    warnings: [...warnings],
    map: (event: ConversationEventPage["events"][number]) => rollout.records.map(event),
    cursors,
    version: projectionFingerprint([
      binding,
      native.size.toString(),
      native.mtimeNs.toString(),
      native.ctimeNs.toString(),
      ...rollout.evidence,
    ]),
  };
}

export async function projectCodexHistory(options: Source & { request: ProjectionRequest }) {
  const { request } = options;
  const view = await readSnapshot(options, request.sessionId).catch((error: unknown) => {
    currentTask()?.checkpoint();
    if (error instanceof Error && error.message === errors.historyProjectionUnavailable)
      throw error;
    throw new Error(errors.historySourceStale);
  });
  const proof = projectionFingerprint(view.evidence);
  const projected = projectWorkerReports(options.dataDir, request.sessionId, {
    events: view.events,
  });
  const version = projectionFingerprint([
    view.version,
    ...projected.events.map((event) => event.worker_reports ?? null),
  ]);
  const result = historyProjectionCache.read(projectionFingerprint([version, options.secret]), () =>
    buildHistoryProjection({
      sessionId: request.sessionId,
      version,
      count: projected.events.length,
      partial: view.partial,
      read(index) {
        const event = projected.events[index]!;
        // The isolated reader cannot register an image with the host's image store.
        const { images, ...history } = event;
        return {
          ...view.map(history),
          ...(images?.length && { coverageReduced: true }),
          pageCursor: view.cursors.jump(view.row(event.id)!, view.evidence.length, proof),
        };
      },
      locate: historyProjectionLocation(options.workspace),
    }),
  );
  return historyProjectionPage(result, request, view.cursors);
}

export async function readCodexProjectionJump(
  options: Source & { sessionId: string; cursor: string; limit: number },
): Promise<ConversationEventPage> {
  const limit = Math.min(100, Math.max(1, options.limit));
  const view = await readSnapshot(options, options.sessionId, {
    cursor: options.cursor,
    limit,
  }).catch((error: unknown) => {
    if (error instanceof Error && error.message === errors.transcriptCursorInvalid) throw error;
    currentTask()?.checkpoint();
    throw new Error(errors.historySourceStale);
  });
  const events: ConversationEventPage["events"] = [];
  let bytes = 128;
  let start = view.events.length;
  while (start > 0 && events.length < limit) {
    const { images: _images, ...event } = view.events[start - 1]!;
    const cost = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (bytes + cost > MAX_PAGE_BYTES) break;
    bytes += cost;
    events.push(event);
    start--;
  }
  if (!events.length) throw new Error(errors.historySourceStale);
  return {
    events: events.reverse(),
    next_cursor:
      start > 0
        ? view.cursors.jump(
            view.row(view.events[start - 1]!.id)!,
            view.evidence.length,
            projectionFingerprint(view.evidence),
          )
        : null,
    warnings: view.warnings,
  };
}
