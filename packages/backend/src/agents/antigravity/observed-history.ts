import { createHash, randomUUID } from "node:crypto";
import { projectPublicToolOutput } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../../managed-ledger";
import { OBSERVED_HISTORY_ITEM_PREFIX } from "../../sessions/stream-coverage";

type Item = Record<string, unknown>;
/** Match the subscription limit while retaining the opening input as a turn boundary. */
export function boundedHistoryTurn(values: Iterable<Item>, turnId: string) {
  const items = [...values].filter((item) => item.turn_id === turnId);
  if (items.length <= 100) return items;
  const input = items.find((item) => item.kind === "user-message");
  const recent = items.slice(-100);
  return input && !recent.includes(input) ? [input, ...recent.slice(1)] : recent;
}

const MAX_BYTES = 256 * 1024;
const MAX_ITEMS = 50;
const dispatchContext = /(?:Project Agent notice:|Worker role: |Task from your Project Agent:)/;
const privateEnvelope = /\[AgentKib report\]/;

/** Read the durable current assignment generation for a Worker session. */
export function currentAssignmentLaneId(dataDir: string, sessionId: string): string | undefined {
  try {
    return (
      withManagedLedgerReader(
        dataDir,
        (db) => {
          const rows = db
            .prepare(`SELECT json_extract(lane.value,'$.id') AS lane_id
              FROM orchestration_leads lead, json_each(lead.record,'$.lanes') lane
              WHERE lane.type='object' AND json_extract(lane.value,'$.sessionId')=? LIMIT 2`)
            .all(sessionId) as Array<{ lane_id?: unknown }>;
          return rows.length === 1 && typeof rows[0]?.lane_id === "string"
            ? rows[0].lane_id
            : undefined;
        },
        "no-wait",
      ) ?? undefined
    );
  } catch {
    return;
  }
}

/** The dispatch ledger's exact input proof isolates the task from the host-added context. */
export function observedAntigravityInput(
  dataDir: string,
  sessionId: string,
  requestId: string,
  text?: string,
  laneId?: string,
) {
  if (text === undefined) return;
  if (laneId && currentAssignmentLaneId(dataDir, sessionId) !== laneId)
    return { content: undefined };
  if (!dispatchContext.test(text)) return { content: text };
  try {
    if (!laneId) return { content: undefined };
    const fingerprint = createHash("sha256")
      .update(text.replaceAll("\r\n", "\n").trim())
      .digest("hex");
    const row = withManagedLedgerReader(
      dataDir,
      (db) =>
        db
          .prepare(
            "SELECT body_start,body_fingerprint,lane_id FROM worker_dispatches WHERE request_id=? AND worker_id=? AND lane_id=?",
          )
          .get(requestId, sessionId, laneId) as
          | { body_start?: number; body_fingerprint?: string; lane_id?: unknown }
          | undefined,
      "no-wait",
    );
    const start = row?.body_start;
    if (
      typeof row?.lane_id === "string" &&
      row.lane_id &&
      row.body_fingerprint === fingerprint &&
      typeof start === "number" &&
      Number.isSafeInteger(start) &&
      start >= 0 &&
      start <= text.length
    )
      return { content: text.slice(start) };
  } catch {
    // A private input without an exact dispatch match is omitted from the window.
  }
  return { content: undefined };
}
export const observedInput = (d: string, s: string, laneId?: string) => (r: string, t: string) =>
  observedAntigravityInput(d, s, r, t, laneId)?.content;
export const configureObservedInput = (
  runner: { setObservedInput(input: (id: string, text: string) => string | undefined): void },
  dataDir: string,
  sessionId: string,
  laneId?: string,
) => runner.setObservedInput(observedInput(dataDir, sessionId, laneId));
export const configureInput = (
  r: { setObservedInput(i: (id: string, text: string) => string | undefined): void },
  d: string,
  s: string,
  laneId?: string,
) => r.setObservedInput(observedInput(d, s, laneId));

export function createObservedHistoryReader(
  attachments: { get(id: string): any },
  runtimeBootId: string,
  verify: (id: string, record: any) => void,
) {
  return observedHistoryReader(attachments, runtimeBootId, verify);
}
export function verifiedObservedHistory(
  read: { items: Item[]; current(): boolean } | undefined,
  verify: () => void,
) {
  if (!read) throw new Error("session-unavailable");
  return {
    items: read.items,
    verify: () => {
      verify();
      if (!read.current()) throw new Error("session-unavailable");
    },
  };
}

export function readObservedHistory(
  history: AntigravityObservedHistory | undefined,
  live: Item,
  revision: number,
  connected: boolean,
  turnId: string | null,
  items: Iterable<Item>,
  input?: Item,
) {
  if (
    !history ||
    !connected ||
    live.revision !== revision ||
    !turnId ||
    turnId === "agentkib-prompt-dispatch-in-progress"
  )
    return;
  if (live.turnId !== turnId) return;
  return history.read(turnId, items, input);
}

export function verifiedProviderObservedHistory(
  record: {
    runner: { observedHistory(live: Item): { items: Item[]; current(): boolean } | undefined };
    workspaceId: string;
  },
  live: Item,
  runtimeBootId: string,
  invalid: boolean,
  verify: () => void,
) {
  if (invalid || live.workspaceId !== record.workspaceId || live.runtimeBootId !== runtimeBootId)
    throw new Error("session-unavailable");
  verify();
  return verifiedObservedHistory(record.runner.observedHistory(live), verify);
}

export function providerObservedHistory(
  record: {
    runner: { observedHistory(live: Item): { items: Item[]; current(): boolean } | undefined };
    workspaceId: string;
  },
  live: Item,
  runtimeBootId: string,
  invalid: boolean,
  verify: () => void,
) {
  return verifiedProviderObservedHistory(record, live, runtimeBootId, invalid, verify);
}

export function providerObservedWindow(
  record: {
    runner: { observedHistory(live: Item): { items: Item[]; current(): boolean } | undefined };
    workspaceId: string;
  },
  live: Item,
  runtimeBootId: string,
  invalid: boolean,
  verify: () => void,
) {
  return verifiedProviderObservedHistory(record, live, runtimeBootId, invalid, verify);
}

export function observeProviderHistory(
  record: {
    binding?: { storageScope?: string };
    workspaceId: string;
    runner: { observedHistory(live: Item): { items: Item[]; current(): boolean } | undefined };
  },
  live: Item,
  runtimeBootId: string,
  invalid: boolean,
  verify: () => void,
) {
  if (live.status === "outcome-unknown" || live.reason === "control-outcome-unconfirmed") return;
  if (record.binding?.storageScope !== "shared-slot") return;
  return providerObservedWindow(record, live, runtimeBootId, invalid, verify);
}

export function observedInputFor(
  storageScope: string | undefined,
  dataDir: string,
  sessionId: string,
  requestId: string,
  text?: string,
) {
  return storageScope === "shared-slot"
    ? observedAntigravityInput(
        dataDir,
        sessionId,
        requestId,
        text,
        currentAssignmentLaneId(dataDir, sessionId),
      )
    : undefined;
}

export const providerObservedRecord = (
  record: Parameters<typeof observeProviderHistory>[0] | undefined,
  live: Item,
  runtimeBootId: string,
  verify: () => void,
) => record && observeProviderHistory(record, live, runtimeBootId, false, verify);

export type ObservedHistoryReader = (
  id: string,
  live: Item,
) => ReturnType<typeof providerObservedRecord>;

export function observedHistoryReader<TRecord extends Parameters<typeof observeProviderHistory>[0]>(
  attachments: { get(id: string): TRecord | undefined },
  runtimeBootId: string,
  verify: (id: string, record: TRecord) => void,
): ObservedHistoryReader {
  return (id, live) => {
    const record = attachments.get(id);
    return record && providerObservedRecord(record, live, runtimeBootId, () => verify(id, record));
  };
}

export const observedProvider = providerObservedRecord;
export const observedP = providerObservedRecord;

export function clearProviderObservedHistory(
  records: Iterable<{ runner: { clearObservedHistory(): void } }>,
) {
  for (const record of records) record.runner.clearObservedHistory();
}

export const clearObserved = clearProviderObservedHistory;

export const clearProvider = clearProviderObservedHistory;
export const observed = providerObservedRecord;

export const runnerObservedHistory = (
  history: AntigravityObservedHistory | undefined,
  turnId: string | null,
  items: Iterable<Item>,
  inputFor?: (requestId: string, text: string) => string | undefined,
) => history?.read(turnId!, items, undefined, inputFor);

function publicText(content: string): string | undefined {
  if (
    dispatchContext.test(content) ||
    privateEnvelope.test(content) ||
    Buffer.byteLength(content) > MAX_BYTES
  )
    return;
  const projected = projectPublicToolOutput(content, { kind: "ordinary" });
  if (projected.kind !== "omitted") return projected.text;
}

function itemsForTurn(
  items: Iterable<Item>,
  turnId: string,
  scope: string,
  inputFor?: (requestId: string, text: string) => string | undefined,
): Item[] {
  const rows: Item[] = [];
  const opening = `live:${turnId}:user`;
  let input: Item | undefined;
  for (const item of items) {
    if (item.turn_id !== turnId || typeof item.id !== "string") continue;
    const { id, kind } = item;
    if (kind === "user-message" && id !== opening) continue;
    if (kind !== "user-message" && kind !== "agent-message" && kind !== "tool-summary") continue;
    if (kind === "user-message") {
      const requestId = item.worker_report_request_id;
      const text = item.content;
      input =
        typeof requestId === "string" && typeof text === "string" && inputFor
          ? { ...item, content: inputFor(requestId, text) ?? undefined }
          : item;
    } else rows.push(item);
  }
  const project = (item: Item) => {
    const { id, kind } = item;
    const content = typeof item.content === "string" ? publicText(item.content) : undefined;
    if (content === undefined) return;
    const status = item.tool_status;
    return {
      id: `${OBSERVED_HISTORY_ITEM_PREFIX}${scope}:${createHash("sha256")
        .update(JSON.stringify([turnId, kind, id]))
        .digest("hex")}`,
      kind,
      turn_id: turnId,
      content,
      attachment_count: 0,
      truncated: item.truncated === true,
      ephemeral: true,
      ...(typeof item.worker_report_request_id === "string" && {
        worker_report_request_id: item.worker_report_request_id,
      }),
      ...(kind === "tool-summary" && { tool_name: "tool" }),
      ...(typeof status === "string" &&
        ["pending", "in_progress", "completed", "failed"].includes(status) && {
          tool_status: status,
        }),
    };
  };
  const projectedInput = input && project(input);
  const inputBytes = projectedInput ? Buffer.byteLength(JSON.stringify(projectedInput)) : 0;
  const first = inputBytes <= MAX_BYTES ? projectedInput : undefined;
  const kept: Item[] = first ? [first] : [];
  let bytes = first ? inputBytes : 0;
  const tail: Item[] = [];
  for (const item of rows.slice(-(MAX_ITEMS - kept.length)).reverse()) {
    const row = project(item);
    if (!row) continue;
    const size = Buffer.byteLength(JSON.stringify(row));
    if (bytes + size > MAX_BYTES) continue;
    bytes += size;
    tail.push(row);
  }
  return kept.concat(tail.reverse());
}

const MAX_OBSERVED_BYTES = 8 * 1024 * 1024;
type StoredTurn = { items: Item[]; bytes: number; retained: boolean };
const previousTurns = new Map<string, StoredTurn>();
let previousBytes = 0;

function removePrevious(scope: string, evicted = false) {
  const previous = previousTurns.get(scope);
  if (previous) {
    previousBytes -= previous.bytes;
    if (evicted) previous.retained = false;
  }
  previousTurns.delete(scope);
}

/** One acknowledged turn per attachment under a shared process-local byte budget. */
export class AntigravityObservedHistory {
  readonly #scope = randomUUID();
  #generation = 0;
  #invalidThrough?: string;

  settle(
    turnId: string,
    items: Iterable<Item>,
    inputFor?: (requestId: string, text: string) => string | undefined,
  ) {
    if (turnId === this.#invalidThrough) return;
    const projected = itemsForTurn(items, turnId, this.#scope, inputFor);
    if (!projected.length) return removePrevious(this.#scope);
    const bytes = Buffer.byteLength(JSON.stringify(projected));
    removePrevious(this.#scope);
    while (previousBytes + bytes > MAX_OBSERVED_BYTES) {
      const oldest = previousTurns.keys().next().value;
      if (oldest === undefined) break;
      removePrevious(oldest, true);
    }
    previousTurns.set(this.#scope, { items: projected, bytes, retained: true });
    previousBytes += bytes;
  }

  clear(turnId?: string | null) {
    removePrevious(this.#scope);
    this.#invalidThrough = turnId ?? undefined;
    this.#generation++;
  }

  read(
    turnId: string | null,
    items: Iterable<Item>,
    input?: Item,
    inputFor?: (requestId: string, text: string) => string | undefined,
  ) {
    const previous = previousTurns.get(this.#scope);
    const generation = this.#generation;
    const active =
      turnId && turnId !== this.#invalidThrough
        ? itemsForTurn(input ? [...items, input] : items, turnId, this.#scope, inputFor)
        : [];
    return {
      items: [...(previous?.items ?? []), ...active],
      current: () => this.#generation === generation && (!previous || previous.retained),
    };
  }
}
