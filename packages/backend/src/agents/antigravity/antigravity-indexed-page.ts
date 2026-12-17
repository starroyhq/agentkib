import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ConversationEvent, ConversationEventPage } from "../../session-events";
import { MAX_MESSAGE_BYTES, MAX_PAGE_BYTES, truncateUtf8 } from "../../session-events";
import type { AntigravityLocalSurface } from "./antigravity-local-store";

const MAX_CELL_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const PAGE_READ_BYTES = 4 * 1024 * 1024;
const MAX_CHUNKS = 10_000;
const decoder = new TextDecoder("utf-8", { fatal: true });
type PageRequest = {
  id: string;
  surface: AntigravityLocalSurface | "shared";
  prefix: string;
  cursor: string | null;
  limit: number;
};
type Step = { number: number; event: ConversationEvent };
const FIELDS = [
  "conversation_id",
  "chunk_first_step",
  "chunk_last_step",
  "user_body",
  "agent_body",
  "user_step_byte_offsets",
  "agent_step_byte_offsets",
] as const;
type Field = (typeof FIELDS)[number];

function chunkCell(column: string) {
  return `CASE WHEN length(${column})=0 THEN '' ELSE substr(CAST(${column} AS BLOB),1,${MAX_CELL_BYTES + 1}) END`;
}

function indexedContent(db: DatabaseSync) {
  // FTS5's xColumn can fetch all payload columns from its content row even when
  // the caller only needs coordinates. Read the verified shadow schema directly.
  const shadow = db
    .prepare(
      "SELECT 1 FROM pragma_table_list WHERE schema='main' AND name='conversations_fts_content' AND type='shadow'",
    )
    .get();
  if (shadow) {
    const columns = new Map(
      db
        .prepare("PRAGMA table_info(conversations_fts)")
        .all()
        .filter((row) => Number.isSafeInteger(row.cid) && Number(row.cid) >= 0)
        .map((row) => [row.name, `c${row.cid}`]),
    );
    const shadowColumns = new Set(
      db
        .prepare("PRAGMA table_info(conversations_fts_content)")
        .all()
        .map((row) => row.name),
    );
    if (
      shadowColumns.has("id") &&
      FIELDS.every((field) => columns.has(field) && shadowColumns.has(columns.get(field)!))
    )
      return {
        table: "conversations_fts_content",
        rowId: "id",
        column: (field: Field) => columns.get(field)!,
      };
  }
  return { table: "conversations_fts", rowId: "rowid", column: (field: Field) => field };
}

export function indexedAntigravityEntry(db: DatabaseSync) {
  const { table, column } = indexedContent(db);
  return db.prepare(`SELECT 1 FROM ${table} WHERE ${column("conversation_id")}=? LIMIT 1`);
}

type ChunkCoordinates = { rowid: number; first: number; last: number };
const MAX_CATALOG_COORDINATES = MAX_CHUNKS * 10;
const MAX_TARGETED_LOOKUPS = 16;
const MAX_COORDINATE = BigInt(Number.MAX_SAFE_INTEGER);

function chunkSources(db: DatabaseSync) {
  const { table, rowId, column } = indexedContent(db);
  const coordinates = `${rowId} AS rowid,${column("chunk_first_step")} AS first,
    ${column("chunk_last_step")} AS last`;
  const field = (name: Field) => chunkCell(column(name));
  // SQLite can fail while converting a row to JS before iterate() yields it.
  const lossless = (sql: string) => {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  };
  return {
    scan: () =>
      lossless(`SELECT ${coordinates},${column("conversation_id")} AS id
        FROM ${table} ORDER BY ${rowId} LIMIT ${MAX_CATALOG_COORDINATES + 1}`),
    forSession: () =>
      lossless(`SELECT ${coordinates} FROM ${table}
        WHERE ${column("conversation_id")} = ? LIMIT ${MAX_CHUNKS + 1}`),
    body: () =>
      db.prepare(`SELECT ${field("user_body")} AS user_body,${field("agent_body")} AS agent_body,
        ${field("user_step_byte_offsets")} AS user_offsets,
        ${field("agent_step_byte_offsets")} AS agent_offsets FROM ${table} WHERE ${rowId}=?`),
  };
}

function coordinate(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^[0-9]{1,16}$/.test(value)) value = BigInt(value);
  if (typeof value === "bigint" && value >= 0n && value <= MAX_COORDINATE) return Number(value);
  throw new Error("Invalid Antigravity search coordinate");
}

function chunkCoordinates(chunk: Record<string, SQLOutputValue>): ChunkCoordinates {
  const first = coordinate(chunk.first);
  const last = coordinate(chunk.last);
  if (first > last) throw new Error("Invalid Antigravity search order");
  return { rowid: coordinate(chunk.rowid), first, last };
}

const newestFirst = (a: ChunkCoordinates, b: ChunkCoordinates) =>
  b.last - a.last || a.rowid - b.rowid;

class ProjectionLimit extends Error {}

type CandidateWorkspaces = ReadonlyMap<string, readonly string[]>;
type Coordinates = { count: number; rows: ChunkCoordinates[] };
const emptyCoordinates = (): Coordinates => ({ count: 0, rows: [] });

function supplementTargets(
  candidates: CandidateWorkspaces,
  observed: ReadonlyMap<string, Coordinates>,
  oversized: ReadonlySet<string>,
) {
  const groups = new Map<string, string[]>();
  const ranked = [...candidates.keys()]
    .filter((id) => !oversized.has(id))
    .sort((a, b) => {
      const left = observed.get(a);
      const right = observed.get(b);
      return (
        Number(!!right?.rows.length) - Number(!!left?.rows.length) ||
        (left?.count ?? 0) - (right?.count ?? 0) ||
        a.localeCompare(b)
      );
    });
  const targets: string[] = [];
  for (const hit of [true, false]) {
    groups.clear();
    for (const id of ranked) {
      if (!!observed.get(id)?.rows.length !== hit) continue;
      // Aliased workspaces share one proof and one debit for this physical target.
      const workspace = candidates
        .get(id)!
        .reduce((first, candidate) => (first === "" || candidate < first ? candidate : first), "");
      let group = groups.get(workspace);
      if (!group) groups.set(workspace, (group = []));
      group.push(id);
    }
    let round = [...groups.keys()].sort().map((workspace) => groups.get(workspace)!);
    for (let offset = 0; round.length; offset++) {
      const remaining: typeof round = [];
      for (const group of round) {
        targets.push(group[offset]!);
        if (targets.length === MAX_TARGETED_LOOKUPS) return targets;
        if (offset + 1 < group.length) remaining.push(group);
      }
      round = remaining;
    }
  }
  return targets;
}

/** Spend one coordinate and text budget per physical snapshot. */
export function readableAntigravityEntries(
  db: DatabaseSync,
  candidates: CandidateWorkspaces,
  surface: AntigravityLocalSurface,
  knownIds: ReadonlySet<string> = new Set(candidates.keys()),
) {
  const source = chunkSources(db);
  const body = source.body();
  const readable = new Set<string>();
  const invalid = new Set<string>();
  const oversized = new Set<string>();
  const unproved = new Set<string>();
  const bySession = new Map<string, Coordinates>();
  let unattributed = false;
  let scanned = 0;
  let overflow = false;
  let limited = false;
  const collect = (id: string, bounds: ChunkCoordinates | undefined) => {
    if (oversized.has(id)) return;
    let session = bySession.get(id);
    if (!session) bySession.set(id, (session = emptyCoordinates()));
    if (++session.count > MAX_CHUNKS) {
      oversized.add(id);
      bySession.delete(id);
    } else if (bounds) session.rows.push(bounds);
    else invalid.add(id);
  };
  const parse = (chunk: Record<string, SQLOutputValue>) => {
    try {
      return chunkCoordinates(chunk);
    } catch {
      return undefined;
    }
  };
  for (const chunk of source.scan().iterate()) {
    const id = typeof chunk.id === "string" && chunk.id ? chunk.id : undefined;
    const bounds = parse(chunk);
    if (!id || (!bounds && !knownIds.has(id))) unattributed = true;
    else if (candidates.has(id)) collect(id, bounds);
    if (++scanned > MAX_CATALOG_COORDINATES) {
      // The extra row gives a scheduling hint, never complete coverage.
      overflow = true;
      break;
    }
  }
  if (overflow) {
    const targets = supplementTargets(candidates, bySession, oversized);
    bySession.clear();
    const forSession = source.forSession();
    for (const id of targets) for (const chunk of forSession.iterate(id)) collect(id, parse(chunk));
    const selected = new Set(targets);
    for (const id of candidates.keys())
      if (!selected.has(id) && !oversized.has(id)) unproved.add(id);
    limited = true;
  }
  let bytes = 0;
  const spend = (size: number) => {
    if (bytes + size > MAX_SCAN_BYTES) throw new ProjectionLimit();
    bytes += size;
  };
  let pending = [...bySession]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([id, session]) =>
      session.rows.length
        ? [
            {
              id,
              rows: session.rows.sort(newestFirst),
              offset: 0,
              page: new IndexedPage(
                { id, surface, prefix: "", cursor: null, limit: 1 },
                Infinity,
                true,
              ),
            },
          ]
        : [],
    );
  const tails: typeof pending = [];
  const inspect = (item: (typeof pending)[number], page: IndexedPage) => {
    const bounds = item.rows[item.offset++]!;
    try {
      const row = body.get(bounds.rowid);
      if (!row) throw new Error("Antigravity search chunk changed during read");
      if (page.collect(row, bounds, spend)) invalid.add(item.id);
    } catch (error) {
      if (error instanceof ProjectionLimit) return false;
      invalid.add(item.id);
    }
    return true;
  };
  while (pending.length) {
    const remaining: typeof pending = [];
    for (const [index, item] of pending.entries()) {
      if (!inspect(item, item.page)) {
        for (const unfinished of remaining) unproved.add(unfinished.id);
        for (const unfinished of pending.slice(index)) unproved.add(unfinished.id);
        return { readable, invalid, oversized, unproved, unattributed, limited: true };
      }
      const next = item.rows[item.offset];
      if (item.page.provesFirstEvent(next)) {
        readable.add(item.id);
        if (next) tails.push(item);
      } else if (next) remaining.push(item);
    }
    pending = remaining;
  }
  // Spend any remaining budget detecting tail damage after all targets got a first-page chance.
  for (const item of tails) {
    const request = item.page.request;
    while (item.offset < item.rows.length) {
      const independentChunk = new IndexedPage(request, Infinity, true);
      if (!inspect(item, independentChunk))
        return { readable, invalid, oversized, unproved, unattributed, limited: true };
    }
  }
  return { readable, invalid, oversized, unproved, unattributed, limited };
}

function payload(value: unknown): Buffer {
  const bytes =
    typeof value === "string"
      ? Buffer.from(value)
      : value instanceof Uint8Array
        ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        : null;
  if (!bytes || bytes.length > MAX_CELL_BYTES) throw new Error("Invalid Antigravity local record");
  return bytes;
}
function projectRole(
  body: Buffer,
  offsetBytes: Buffer,
  before: number,
  bounds: { first: number; last: number },
  role: "user" | "agent",
  { surface, id }: PageRequest,
  seen: Set<number>,
  partial: boolean,
) {
  const offsets: unknown = JSON.parse(decoder.decode(offsetBytes), ((
    _key: string,
    value: unknown,
    context?: { source?: string },
  ) => {
    // Require the exact unsigned decimal token, even if JSON.parse already rounded it.
    if (typeof value !== "number") return value;
    if (!context?.source || !/^[0-9]{1,16}$/.test(context.source))
      throw new Error("Invalid Antigravity search offsets");
    return coordinate(context.source);
  }) as Parameters<typeof JSON.parse>[1]);
  if (!Array.isArray(offsets) || offsets.length > MAX_CHUNKS)
    throw new Error("Invalid Antigravity search offsets");
  const events: Step[] = [];
  const claimed: number[] = [];
  let damaged = false;
  let previousStep = -1,
    previousOffset = -1;
  for (const [index, pair] of offsets.entries()) {
    const next = offsets[index + 1];
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      pair.some((value) => !Number.isSafeInteger(value) || value < 0) ||
      pair[0] <= previousStep ||
      pair[1] <= previousOffset ||
      pair[1] >= body.length ||
      pair[0] < bounds.first ||
      pair[0] > bounds.last
    )
      throw new Error("Invalid Antigravity search offsets");
    const end =
      next === undefined
        ? body.length
        : Array.isArray(next) && Number.isSafeInteger(next[1])
          ? next[1]
          : -1;
    if (end <= pair[1] || end > body.length) throw new Error("Invalid Antigravity search order");
    previousStep = pair[0];
    previousOffset = pair[1];
    if (pair[0] >= before && partial) continue;
    if (seen.has(pair[0])) {
      if (!partial) throw new Error("Invalid Antigravity search order");
      damaged = true;
      continue;
    }
    claimed.push(pair[0]);
    if (pair[0] >= before) continue;
    const content = decoder.decode(body.subarray(pair[1], end));
    if (!content.trim()) continue;
    events.push({
      number: pair[0],
      event: {
        id: `antigravity-local-${surface}-${id}-${pair[0]}`,
        kind: role === "user" ? "user-message" : "agent-message",
        timestamp: null,
        ...truncateUtf8(content, MAX_MESSAGE_BYTES),
        tool_name: null,
        tool_status: null,
        duration_ms: null,
        attachment_count: 0,
      },
    });
  }
  for (const step of claimed) seen.add(step);
  return { events, damaged };
}

function projectChunk(
  row: Record<string, SQLOutputValue>,
  before: number,
  bounds: { first: number; last: number },
  request: PageRequest,
  seen: Set<number>,
  partial: boolean,
  bytes: (size: number) => void,
) {
  const roles = ["user", "agent"] as const;
  const size = (value: SQLOutputValue | undefined) =>
    value instanceof Uint8Array ? value.byteLength : 0;
  // Charge the whole materialized chunk before its first role enters the projection.
  bytes(
    roles.reduce((total, role) => {
      const textBytes = size(row[`${role}_body`]);
      return total + textBytes + (textBytes || partial ? size(row[`${role}_offsets`]) : 0);
    }, 0),
  );
  const events: Step[] = [];
  let damaged = false;
  for (const role of roles) {
    const text = row[`${role}_body`];
    const coordinates = row[`${role}_offsets`];
    try {
      const body = payload(text);
      if (body.length) {
        const projected = projectRole(
          body,
          payload(coordinates),
          before,
          bounds,
          role,
          request,
          seen,
          partial,
        );
        events.push(...projected.events);
        damaged ||= projected.damaged;
      }
    } catch (error) {
      if (!partial) throw error;
      damaged = true;
    }
  }
  return { events, damaged };
}

class IndexedPage {
  #selected: Step[] = [];
  readonly #seen = new Set<number>();
  more = false;

  constructor(
    readonly request: PageRequest,
    private readonly before: number,
    private readonly partial: boolean,
  ) {}

  get oldest() {
    return this.#selected.at(-1)?.number;
  }

  provesFirstEvent(next?: ChunkCoordinates) {
    const newest = this.#selected[0]?.number;
    return newest !== undefined && (!next || newest > next.last);
  }

  collect(
    row: Record<string, SQLOutputValue>,
    bounds: ChunkCoordinates,
    bytes: (size: number) => void,
  ) {
    const projected = projectChunk(
      row,
      this.before,
      bounds,
      this.request,
      this.#seen,
      this.partial,
      bytes,
    );
    if (!this.partial && this.#seen.size > MAX_CHUNKS)
      throw new Error("Antigravity search projection exceeds event limit");
    this.#selected.push(...projected.events);
    this.#selected.sort((a, b) => b.number - a.number);
    let size = 0;
    let count = 0;
    for (const { event } of this.#selected) {
      size += Buffer.byteLength(event.content ?? "") + 256;
      if (count >= this.request.limit || size > MAX_PAGE_BYTES) break;
      count++;
    }
    this.more ||= count < this.#selected.length;
    this.#selected.length = count;
    return projected.damaged;
  }

  finish(unreadThrough?: number): ConversationEventPage {
    if (unreadThrough !== undefined) {
      // Steps in an uninspected overlap must not advance the cursor.
      this.#selected = this.#selected.filter(({ number }) => number > unreadThrough);
      this.more = this.#selected.length > 0;
    }
    const oldest = this.oldest;
    return {
      next_cursor: this.more && oldest !== undefined ? `${this.request.prefix}${oldest}` : null,
      events: this.#selected.reverse().map(({ event }) => event),
      warnings: ["history.warning.partial"],
    };
  }
}

/** Scan coordinates losslessly, then use the same projector as the catalog's first-page proof. */
export function readIndexedAntigravityPage(
  db: DatabaseSync,
  request: PageRequest,
  observeBytes?: (bytes: number) => void,
  partial = false,
): ConversationEventPage {
  const { id, prefix, cursor } = request;
  let before = Infinity;
  if (cursor !== null) {
    const step = cursor.slice(prefix.length);
    if (!cursor.startsWith(prefix) || !/^\d+$/.test(step) || !Number.isSafeInteger(Number(step)))
      throw new Error("Invalid Antigravity local cursor");
    before = Number(step);
  }
  const source = chunkSources(db);
  const raw = source.forSession().all(id);
  if (raw.length > MAX_CHUNKS)
    throw new Error(
      partial
        ? REMOTE_ERROR_CODES.historySourceUnavailable
        : "Antigravity search index exceeds chunk limit",
    );
  const chunks: ChunkCoordinates[] = [];
  for (const chunk of raw)
    try {
      chunks.push(chunkCoordinates(chunk));
    } catch (error) {
      if (!partial) throw error;
    }
  chunks.sort(newestFirst);
  const readChunk = source.body();
  const page = new IndexedPage(request, before, partial);
  let bytes = 0;
  for (const bounds of chunks) {
    if (bounds.first >= before) continue;
    // Ranges can overlap. Stop only after later chunks cannot have steps in this page.
    const oldest = page.oldest;
    if (oldest !== undefined && bounds.last < oldest && (page.more || bytes >= PAGE_READ_BYTES)) {
      page.more = true;
      break;
    }
    const row = readChunk.get(bounds.rowid);
    if (!row) throw new Error("Antigravity search chunk changed during read");
    try {
      page.collect(row, bounds, (size) => {
        if (bytes + size > MAX_SCAN_BYTES)
          throw new ProjectionLimit("Antigravity search projection exceeds limit");
        bytes += size;
        if (size) observeBytes?.(size);
      });
    } catch (error) {
      if (!(partial && error instanceof ProjectionLimit)) throw error;
      return page.finish(bounds.last);
    }
  }
  return page.finish();
}
