import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { readEventDocument, type DocumentSource } from "../../session-document-providers";
import type { ConversationEventPage } from "../../session-events";
import {
  type AntigravityLocalStore,
  fields,
  type AntigravityTrajectoryVersion,
} from "./antigravity-local-store";

const MAX_TEXT = 2 * 1024 * 1024;
const MAX_PAGE = 16 * 1024 * 1024;
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const changed = () => new Error(REMOTE_ERROR_CODES.historySourceChanged);
const stale = () => new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
const unreadable = () => new Error(REMOTE_ERROR_CODES.transcriptUnreadable);

/** Plain data for the history worker. Neither a launcher nor a write lease crosses this boundary. */
export type CliHistorySource = {
  id: string;
  file: string;
  scope: string;
  version: string;
  summary: string;
  root: string;
};

function fileVersion(file: string, directory = false) {
  const s = lstatSync(file, { bigint: true });
  if (directory ? !s.isDirectory() : !s.isFile()) throw changed();
  return directory
    ? [s.dev, s.ino].join(":")
    : [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

function checkClosed(file: string) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false }))
      throw new Error(REMOTE_ERROR_CODES.operationBusy);
  }
}

function verify(input: CliHistorySource) {
  const folder = path.dirname(input.file);
  const root = path.dirname(folder);
  const summary = path.join(root, "conversation_summaries.db");
  checkClosed(summary);
  checkClosed(input.file);
  if (
    fileVersion(root, true) !== input.root ||
    !lstatSync(folder).isDirectory() ||
    fileVersion(summary) !== input.summary ||
    JSON.stringify([fileVersion(input.file), null]) !== input.version
  )
    throw changed();
}

export function cliHistorySource(
  local: AntigravityLocalStore,
  id: string,
  version: AntigravityTrajectoryVersion,
  owner: unknown,
): CliHistorySource {
  const root = local.cliRoot();
  if (!root || !version.cli || !version.cliDatabaseIdentity || version.appIde) throw changed();
  const file = local.trajectoryFile(id, version.cliDatabaseIdentity);
  const directory = fileVersion(root, true);
  const input = {
    id,
    file,
    root: directory,
    version: version.cli,
    scope: digest([owner, id, root, directory, version.cliDatabaseIdentity]),
    summary: fileVersion(path.join(root, "conversation_summaries.db")),
  };
  verify(input);
  return input;
}

export function cliSourceIdentity(input: CliHistorySource) {
  return digest([input.scope, input.version, input.summary]);
}

type Fields = ReturnType<typeof fields>;
function single(values: Fields, tag: number) {
  const matches = values.filter(({ number }) => number === tag);
  if (matches.length !== 1) throw unreadable();
  return matches[0]!.value;
}
function nested(values: Fields, tag: number) {
  const field = single(values, tag);
  if (!Buffer.isBuffer(field)) throw unreadable();
  return field;
}

// The CLI envelope repeats the row type and terminal status. Only project the
// matching public text pair. Never infer an assistant answer from tool or context fields.
function message(bytes: Uint8Array, type: 14 | 15, format: unknown) {
  const envelope = fields(Buffer.from(bytes));
  let body: Buffer;
  if (format === null && envelope.length === 1) {
    // Compatibility: early three-column steps have a nested text-only payload.
    const wrapped = fields(nested(envelope, 1));
    if (wrapped.length !== 1) throw unreadable();
    body = nested(wrapped, 1);
  } else {
    if (
      format !== 0 ||
      single(envelope, 1) !== BigInt(type) ||
      single(envelope, 4) !== 3n ||
      envelope.some(({ number }) => number === (type === 14 ? 20 : 19))
    )
      throw unreadable();
    const value = fields(nested(envelope, type === 14 ? 19 : 20));
    body = nested(value, type === 14 ? 2 : 1);
    const repeated = type === 14 ? nested(fields(nested(value, 3)), 1) : nested(value, 8);
    if (!body.equals(repeated)) throw unreadable();
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  if (!text.trim() || text.includes("\0")) throw unreadable();
  return text;
}

type OpenSource = {
  db: DatabaseSync;
  input: CliHistorySource;
  steps: ReturnType<DatabaseSync["prepare"]>;
};
// Compatibility: retired shared-slot steps trajectory reader
function open(input: CliHistorySource): OpenSource {
  verify(input);
  const db = new DatabaseSync(pathToFileURL(input.file).href + "?immutable=1", {
    readOnly: true,
    timeout: 100,
  });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN DEFERRED");
    // Legacy test/old-slot files may only contain the summary/FTS projection.
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_list WHERE schema='main' AND name='steps' AND type='table'",
        )
        .get()
    )
      throw unreadable();
    const columns = db.prepare("PRAGMA table_info(steps)").all();
    if (
      !columns.some((c) => c.name === "idx" && c.pk === 1 && c.type === "INTEGER") ||
      !columns.some((c) => c.name === "step_payload") ||
      !columns.some((c) => c.name === "step_type")
    )
      throw unreadable();
    if (columns.filter((c) => Number(c.pk) > 0).length !== 1) throw unreadable();
    const hasStatus = columns.some((c) => c.name === "status");
    const hasFormat = columns.some((c) => c.name === "step_format");
    if (hasFormat && !hasStatus) throw unreadable();
    // Closed schema variants use the same bounded projection for the page and its proof.
    const steps = hasFormat
      ? db.prepare(`SELECT idx,step_type,status,coalesce(step_format,-1) AS format,length(step_payload) AS bytes,
         CASE WHEN length(step_payload)<=? THEN step_payload END AS payload
         FROM steps WHERE idx<? ORDER BY idx DESC LIMIT ?`)
      : hasStatus
        ? db.prepare(`SELECT idx,step_type,status,0 AS format,length(step_payload) AS bytes,
         CASE WHEN length(step_payload)<=? THEN step_payload END AS payload
         FROM steps WHERE idx<? ORDER BY idx DESC LIMIT ?`)
        : db.prepare(`SELECT idx,step_type,3 AS status,NULL AS format,length(step_payload) AS bytes,
         CASE WHEN length(step_payload)<=? THEN step_payload END AS payload
         FROM steps WHERE idx<? ORDER BY idx DESC LIMIT ?`);
    return { db, input, steps };
  } catch (error) {
    db.close();
    throw error;
  }
}

// A cursor names the originally visible prefix, not an offset from today's end.
// Recheck that prefix on version changes, so appends preserve pagination while
// edits, truncation and a different owner cannot re-label an old page.
function prefix(source: OpenSource, top: number) {
  const hash = createHash("sha256");
  const rows = source.steps.iterate(MAX_TEXT, top + 1, -1);
  for (const row of rows) {
    hash.update(JSON.stringify([row.idx, row.step_type, row.status, row.format, row.bytes]));
    if (row.payload instanceof Uint8Array) hash.update(row.payload);
  }
  return hash.digest("hex");
}

type Position = { end: number; top: number; proof: string };
function position(source: OpenSource, cursor: string | null): Position | undefined {
  if (cursor === null) return;
  const m =
    /^agy-steps-v1:([a-f0-9]{64}):(\d{1,16}):(\d{1,16}):([a-f0-9]{64}):([a-f0-9]{64})$/.exec(
      cursor,
    );
  if (!m || m[1] !== source.input.scope) throw stale();
  const end = Number(m[2]),
    top = Number(m[3]),
    proof = m[5]!;
  if (
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(top) ||
    end < 1 ||
    end > top ||
    top >= Number.MAX_SAFE_INTEGER ||
    (m[4] !== digest(source.input.version) && prefix(source, top) !== proof)
  )
    throw stale();
  return { end, top, proof };
}

function page(
  source: OpenSource,
  cursor: string | null,
  limit: number,
  internal = false,
): ConversationEventPage {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500)
    throw new Error(REMOTE_ERROR_CODES.invalidRequestDetail);
  const { input, steps } = source;
  const pos = position(source, cursor);
  const rows = steps.iterate(MAX_TEXT, pos?.end ?? Number.MAX_SAFE_INTEGER, limit + 1);
  const warnings = new Set<string>();
  const events: ConversationEventPage["events"] = [];
  let oldest = pos?.end,
    top = pos?.top,
    count = 0,
    bytes = 0,
    more = false;
  const damaged = () => warnings.add("TRANSCRIPT_DAMAGED_LINES");
  for (const row of rows) {
    const index = row.idx;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) throw unreadable();
    if (oldest !== undefined && index !== oldest - 1) damaged();
    if (
      count === limit ||
      (row.payload instanceof Uint8Array && bytes + row.payload.byteLength > MAX_PAGE)
    ) {
      more = true;
      break;
    }
    oldest = index;
    top ??= index;
    count++;
    if (Number(row.bytes) > MAX_TEXT) {
      warnings.add("TRANSCRIPT_OVERSIZED_LINES");
      continue;
    }
    if (
      !(row.payload instanceof Uint8Array) ||
      (row.step_type !== 14 && row.step_type !== 15) ||
      row.status !== 3
    ) {
      damaged();
      continue;
    }
    bytes += row.payload.byteLength;
    try {
      events.push({
        id: `antigravity-${input.scope}-${index}`,
        kind: row.step_type === 14 ? "user-message" : "agent-message",
        timestamp: null,
        content: message(row.payload, row.step_type, row.format),
        tool_name: null,
        tool_status: null,
        duration_ms: null,
        attachment_count: 0,
        truncated: false,
      });
    } catch {
      damaged();
    }
  }
  if (!count) throw pos ? stale() : unreadable();
  if (!more && oldest !== 0) damaged();
  const next = more
    ? [
        "agy-steps-v1",
        input.scope,
        oldest,
        top,
        digest(input.version),
        pos?.proof ?? (internal ? digest(null) : prefix(source, top!)),
      ].join(":")
    : null;
  return {
    events: events.reverse(),
    next_cursor: next,
    warnings: [...warnings],
    block_source_scope: "antigravity:" + input.scope,
  };
}

export function readCliEvents(input: CliHistorySource, cursor: string | null, limit: number) {
  const source = open(input);
  try {
    const result = page(source, cursor, limit);
    verify(input);
    return result;
  } finally {
    source.db.close();
  }
}

export async function readCliDocument(input: CliHistorySource, summary: DocumentSource) {
  const source = open(input);
  try {
    const document = await readEventDocument(summary, async (cursor, limit) =>
      page(source, cursor, limit, true),
    );
    verify(input);
    return document;
  } finally {
    source.db.close();
  }
}
