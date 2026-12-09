import { createHash } from "node:crypto";
import { claudeVisibleUpdate } from "./agents/claude/claude-visible-update";
import {
  REMOTE_CONVERSATION_EVENTS,
  sessionProviderDeclaration,
  type ConversationQuestionnaire,
  type ConversationTurnMeta,
} from "@agentkib/runtime-protocol";
import { sessionTitle } from "./agents/codex/codex-sessions";
import {
  claudeToolDetail,
  claudeToolResult,
  claudeToolResultBytes,
  codexItemTool,
  jsonBytes,
  type ClaudeToolResult,
  type NormalizedToolCall,
  type ToolContext,
} from "./conversation-tools";
import { compactionBoundaryEvent } from "./session-compaction-boundary";
import { jsonTimestamp } from "./session-history";
import { codexErrorText, codexTurnErrorEvent } from "./agents/codex/codex-turn-error";
import { codexTurnEndEvent } from "./agents/codex/codex-turn-end";
import { isAutoContinueText } from "./usage-limit";
import {
  claudeCommandInvocation,
  claudeCommandOutput,
  claudeLocalCommandText,
  claudeTaskNotification,
} from "./agents/claude/claude-command-records";
import {
  claudeQuestionHistory,
  claudeQuestionHistoryResult,
} from "./agents/claude/claude-question-history";
import {
  claudeInsertedInput,
  claudeInsertedInputRequest,
} from "./agents/claude/claude-inserted-input";
import {
  nativeClaudeBlockIdentity,
  type ClaudeBlockSource,
} from "./agents/claude/claude-block-identity";
import {
  codexQuestionnaire,
  codexQuestionnaireInput,
  codexQuestionnaireOutput,
  type CodexQuestionnaireOutput,
} from "./agents/codex/codex-question-history";
import {
  compatibleEvents,
  hasText,
  messageText,
  property,
  stringValue,
  toolStatus,
  trimWhitespace,
  truncateUtf8,
  type ConversationEvent,
  type ConversationImage,
  type HistoryFormat,
} from "./session-events";
interface Mirror {
  primary: boolean;
  eventId: string;
  timestamp: string | null;
  turn: string | null;
  sequence: number;
}
interface CodexUserMessageProof {
  offset: number;
  itemId: string;
  requestId?: string;
  turn: string;
  textHash: string;
  images: number;
}
interface ToolResult {
  status: string | null;
  duration: number | null;
  turn: string | null;
  /** Normalized Codex details tied to the same call (MCP, sub-agents, waits). */
  detail?: NormalizedToolCall;
  /** Claude Code's structured result, bounded and redacted. */
  claude?: ClaudeToolResult;
  questionnaire?: ReturnType<typeof claudeQuestionHistoryResult>;
  codexAnswers?: CodexQuestionnaireOutput;
  /** Undefined until an output is seen, null when the evidence cannot be verified. */
  nativeOutput?: { text: string; turn: string | null } | null;
  /** Codex items recorded inside this call, such as code-mode `exec`. */
  children?: number;
  bytes?: number;
}

export interface TranscriptToolOutput {
  readOutput(output: unknown): string | undefined;
  detail(name: string, namespace: unknown, output: string): NormalizedToolCall | undefined;
}

function rememberNativeOutput(entry: ToolResult, text: string | undefined, turn: string | null) {
  const previous = entry.nativeOutput;
  if (
    text === undefined ||
    previous === null ||
    (previous && (previous.text !== text || (previous.turn && turn && previous.turn !== turn)))
  ) {
    entry.nativeOutput = null;
    return;
  }
  if (!previous) entry.bytes = (entry.bytes ?? 0) + Buffer.byteLength(text);
  entry.nativeOutput = { text, turn: previous?.turn ?? turn };
}

type ToolQuestionHistory = (
  name: string,
  input: unknown,
  result: ToolResult | undefined,
) => { value: ConversationQuestionnaire; images?: ConversationImage[] } | undefined;

const questionHistory: Partial<Record<HistoryFormat, ToolQuestionHistory>> = {
  "claude-code": (name, input, result) =>
    claudeQuestionHistory(name, input, result !== undefined, result?.questionnaire),
  codex: (_name, input, result) => {
    const value = codexQuestionnaire(input, result?.codexAnswers, result !== undefined);
    return value && { value };
  },
};

export type HistoryScanContext = ToolContext & { codexManagedMessageIds?: boolean };

export interface EventState {
  format: HistoryFormat;
  claudeBlockSource?: ClaudeBlockSource;
  pending: ConversationEvent[];
  sequence: number;
  mirrors: Map<string, Mirror[]>;
  tools: Map<string, ToolResult>;
  finishedTools: Set<string>;
  visibleTurns: Set<string>;
  associationOrder: [number, string][];
  associationWarning: boolean;
  candidateTurn: string | null;
  turnRangeStart: number;
  /** How tool paths are shown; fixed for one transcript read. */
  context: HistoryScanContext;
  /**
   * Codex call outputs whose call is not read yet (reading is newest-first),
   * by turn. Bounded on its own: losing an entry only loses nesting, so it
   * never raises the association warning.
   */
  openCalls: Map<string, string | null>;
  /** Codex item rows already emitted, bounded the same way. */
  itemRows: Set<string>;
  codexUserMessageProof?: CodexUserMessageProof;
  /** A turn end read before the turn's last item; attached to that item. */
  turnMeta: { turn: string | null; meta: ConversationTurnMeta; timestamp?: string | null } | null;
}
const MAX_OPEN_CALLS = 256;
const MAX_ITEM_ROWS = 2048;
export function initialEventState(
  format: HistoryFormat,
  context: HistoryScanContext = {},
): EventState {
  return {
    format,
    pending: [],
    sequence: 0,
    mirrors: new Map(),
    tools: new Map(),
    finishedTools: new Set(),
    visibleTurns: new Set(),
    associationOrder: [],
    associationWarning: false,
    candidateTurn: null,
    turnRangeStart: 0,
    context,
    openCalls: new Map(),
    itemRows: new Set(),
    turnMeta: null,
  };
}
export function associationCount(state: EventState): number {
  return (
    [...state.mirrors.values()].reduce((sum, values) => sum + values.length, 0) +
    state.tools.size +
    state.finishedTools.size +
    state.visibleTurns.size +
    state.openCalls.size +
    state.itemRows.size +
    state.pending.length
  );
}
export function associationBytes(state: EventState): number {
  return (
    [...state.mirrors.values()].reduce((sum, values) => sum + 256 + values.length * 448, 0) +
    (state.tools.size + state.finishedTools.size + state.visibleTurns.size) * 256 +
    [...state.tools.values()].reduce(
      (sum, value) => sum + (value.turn ? Buffer.byteLength(value.turn) : 0) + (value.bytes ?? 0),
      0,
    ) +
    state.openCalls.size * 320 +
    state.itemRows.size * 128 +
    (state.codexUserMessageProof ? 1024 : 0) +
    (state.turnMeta ? 512 : 0) +
    (state.candidateTurn ? Buffer.byteLength(state.candidateTurn) : 0) +
    state.associationOrder.length * 128
  );
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const claudeMessageIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function remember(state: EventState, kind: number, key: string): void {
  state.associationOrder.push([kind, key]);
  while (state.associationOrder.length > 4096) {
    const [kind, key] = state.associationOrder.shift()!;
    const removed =
      kind === 0
        ? state.mirrors.delete(key)
        : kind === 1
          ? state.tools.delete(key)
          : kind === 2
            ? state.finishedTools.delete(key)
            : state.visibleTurns.delete(key);
    state.associationWarning ||= removed;
  }
}
function normalizedTurn(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const turn = trimWhitespace(value);
  return turn && Buffer.byteLength(turn) <= 256 ? turn : null;
}
function recordTurn(row: any, payload: any): string | null {
  const value = property(payload, ["turn_id"]);
  return (
    normalizedTurn(
      value === undefined ? payload?.internal_chat_message_metadata_passthrough?.turn_id : value,
    ) ?? normalizedTurn(row?.turn_id)
  );
}

function boundedCodexId(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    Buffer.byteLength(value) <= 256
    ? value
    : undefined;
}

function codexUserMessageProvenance(
  state: EventState,
  row: any,
  offset: number,
  endOffset: number | undefined,
): {
  workerReportRequestId?: string;
  codexManagedMessage?: ConversationEvent["codexManagedMessage"];
} {
  const after = state.codexUserMessageProof;
  delete state.codexUserMessageProof;
  const payload = row?.payload;
  if (row?.type === "event_msg" && payload?.type === "user_message")
    return { workerReportRequestId: boundedCodexId(payload.client_id) };
  if (
    row?.type === "event_msg" &&
    payload?.type === "item_completed" &&
    payload.item?.type === "UserMessage"
  ) {
    const item = payload.item;
    const itemId = boundedCodexId(item.id);
    const turn = normalizedTurn(payload.turn_id);
    const content: any[] = Array.isArray(item.content) ? item.content : [];
    const block = content.length === 1 ? content[0] : undefined;
    const requestId =
      block?.type === "text" && typeof block.text === "string"
        ? boundedCodexId(item.client_id)
        : undefined;
    if (!itemId || !turn || (!requestId && !state.context.codexManagedMessageIds)) return {};
    const text = messageText(content);
    const images = content.filter((part) =>
      ["image", "local_image", "localImage"].includes(part?.type),
    ).length;
    if (requestId || text || images)
      state.codexUserMessageProof = {
        offset,
        itemId,
        requestId,
        turn,
        textHash: hash(text ?? ""),
        images,
      };
    return {};
  }
  // Codex records the model's ResponseItem immediately before the native
  // UserMessage. Disjoint physical pairs keep identical messages independent.
  if (
    !after ||
    after.offset !== endOffset ||
    row?.type !== "response_item" ||
    payload?.type !== "message" ||
    payload.role !== "user"
  )
    return {};
  const turn = recordTurn(row, payload);
  const content: any[] = Array.isArray(payload.content) ? payload.content : [];
  const block = content.length === 1 ? content[0] : undefined;
  const matches = hash(messageText(content) ?? "") === after.textHash;
  const images = content.filter((part) => part?.type === "input_image").length;
  return {
    workerReportRequestId:
      (!turn || turn === after.turn) &&
      matches &&
      block?.type === "input_text" &&
      typeof block.text === "string"
        ? after.requestId
        : undefined,
    codexManagedMessage:
      state.context.codexManagedMessageIds &&
      turn === after.turn &&
      matches &&
      images === after.images
        ? { itemId: after.itemId, turnId: after.turn }
        : undefined,
  };
}

function phase(payload: any): ConversationEvent["message_phase"] {
  const value = property(payload, ["phase", "message_phase"]);
  return value === "commentary" || value === "final_answer" ? value : undefined;
}
function mergeTurns(state: EventState, a: string | null, b: string | null): string | null {
  if (a !== null && b !== null && a !== b) {
    state.associationWarning = true;
    return null;
  }
  return a ?? b;
}
function mergeMetadata(
  event: ConversationEvent,
  turn: string | null,
  phase: ConversationEvent["message_phase"],
  attachments: number,
  images: ConversationImage[] = [],
): boolean {
  let conflict = false;
  if (event.turn_id && turn && event.turn_id !== turn) {
    delete event.turn_id;
    conflict = true;
  } else if (!event.turn_id && turn) event.turn_id = turn;
  if (event.message_phase && phase && event.message_phase !== phase) {
    delete event.message_phase;
    conflict = true;
  } else if (!event.message_phase && phase) event.message_phase = phase;
  event.attachment_count = Math.max(event.attachment_count, attachments);
  if (images.length) {
    const existing = event.images ?? [];
    // Codex mirrors one message as URL/data images and local image paths. When
    // both complete attachment lists have the same length, they describe the
    // same ordered images, not additional uploads. Prefer the inline proof,
    // retaining the local basename for presentation.
    if (existing.length === images.length && images.length === event.attachment_count)
      event.images = existing.map((image, index) => {
        const other = images[index]!;
        const preferred = image.mimeType ? image : other.mimeType ? other : image;
        const name = image.name ?? other.name;
        return { ...preferred, ...(name ? { name } : {}) };
      });
    else
      event.images = [
        ...new Map([...existing, ...images].map((image) => [image.id, image])).values(),
      ].slice(0, 32);
  }
  return conflict;
}
/** Marks messages Claude Code wrote itself, which clients show with their line breaks. */
function markCliOutput(events: ConversationEvent[]): void {
  for (const event of events) event.cli_output = true;
}
function message(
  state: EventState,
  offset: number,
  kind: ConversationEvent["kind"],
  timestamp: string | null,
  content: string,
  attachments: number,
  primary: boolean,
  turn: string | null,
  classification: ConversationEvent["message_phase"],
  page: ConversationEvent[],
  id = `event-${offset}`,
  images: ConversationImage[] = [],
  provenance?: {
    workerReportRequestId?: string;
    clientUserMessageId?: string;
    codexManagedMessage?: ConversationEvent["codexManagedMessage"];
  },
): void {
  const { workerReportRequestId, clientUserMessageId, codexManagedMessage } = provenance ?? {};
  // AgentKib's continue after a usage limit is an instruction to the model, not the person's
  // message; Claude Code does not show its own either.
  if (kind === "user-message" && isAutoContinueText(content)) return;
  const event: ConversationEvent = {
    id,
    kind,
    timestamp,
    ...truncateUtf8(content),
    tool_name: null,
    tool_status: null,
    duration_ms: null,
    attachment_count: Math.max(attachments, images.length),
    ...(images.length ? { images } : {}),
    ...(clientUserMessageId ? { clientUserMessageId } : {}),
    ...(workerReportRequestId ? { worker_report_request_id: workerReportRequestId } : {}),
    ...(codexManagedMessage ? { codexManagedMessage } : {}),
  };
  if (turn !== null) event.turn_id = turn;
  if (kind === "agent-message" && classification) event.message_phase = classification;
  if (state.format === "codex") {
    const key = hash(
        `${kind === "user-message" ? "UserMessage" : "AgentMessage"}:${trimWhitespace(content)}`,
      ),
      mirrors = state.mirrors.get(key) ?? [],
      candidates = mirrors
        .map((mirror, index) => ({ mirror, index }))
        .filter(
          ({ mirror }) =>
            mirror.primary !== primary &&
            state.sequence - mirror.sequence <= 64 &&
            !(turn && mirror.turn && turn !== mirror.turn) &&
            ((turn && mirror.turn) ||
              !timestamp ||
              !mirror.timestamp ||
              Math.abs(Date.parse(timestamp) - Date.parse(mirror.timestamp)) <= 1000),
        );
    candidates.sort((a, b) => {
      const rank = (mirror: Mirror): number[] => [
        turn && mirror.turn && turn === mirror.turn ? 0 : 1,
        timestamp && mirror.timestamp
          ? Math.abs(Date.parse(timestamp) - Date.parse(mirror.timestamp))
          : Infinity,
        state.sequence - mirror.sequence,
      ];
      const left = rank(a.mirror),
        right = rank(b.mirror);
      for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
      return 0;
    });
    const ambiguous = candidates.length > 1;
    state.associationWarning ||= ambiguous;
    const candidate = candidates[0];
    if (candidate) {
      const counterpart = mirrors.splice(candidate.index, 1)[0]!,
        existing =
          page.find((value) => value.id === counterpart.eventId) ??
          state.pending.find((value) => value.id === counterpart.eventId);
      let conflict: boolean;
      if (ambiguous) {
        if (existing) {
          delete existing.turn_id;
          delete existing.message_phase;
          delete existing.worker_report_request_id;
          delete existing.codexManagedMessage;
          conflict = false;
        } else conflict = true;
      } else if (existing) {
        conflict = mergeMetadata(
          existing,
          event.turn_id ?? null,
          event.message_phase,
          attachments,
          images,
        );
        // The normal display mirror heuristic may collapse similar messages. It must
        // never transfer provenance to another row.
        if (
          conflict ||
          (workerReportRequestId && existing.worker_report_request_id !== workerReportRequestId)
        )
          delete existing.worker_report_request_id;
      } else
        conflict =
          event.turn_id !== undefined ||
          event.message_phase !== undefined ||
          (primary && attachments > 0);
      state.associationWarning ||= conflict;
      if (!mirrors.length) state.mirrors.delete(key);
      return;
    }
    mirrors.push({ primary, eventId: event.id, timestamp, turn, sequence: state.sequence });
    state.mirrors.set(key, mirrors);
    remember(state, 0, key);
  }
  state.pending.push(event);
}
function tool(
  state: EventState,
  offset: number,
  index: number,
  id: string,
  name: string,
  timestamp: string | null,
  status: string | null,
  turn: string | null,
  eventId?: string,
  input?: unknown,
): void {
  const key = hash(id);
  if (id) {
    if (state.finishedTools.has(key)) return;
    state.finishedTools.add(key);
  }
  remember(state, 2, key);
  const result = state.tools.get(key);
  state.tools.delete(key);
  state.openCalls.delete(key);
  const merged = mergeTurns(state, turn, result?.turn ?? null),
    event: ConversationEvent = {
      id: eventId ?? `tool-${offset}-${index}`,
      kind: "tool-summary",
      timestamp,
      content: null,
      tool_name: sessionTitle(name) ?? "tool",
      tool_status: result?.status ?? toolStatus(status),
      duration_ms: result?.duration ?? null,
      attachment_count: 0,
      truncated: false,
    };
  if (merged !== null) event.turn_id = merged;
  if (result?.detail) {
    event.tool = result.detail.detail;
    // `js` names a transport for MCP calls; the MCP tool name says what ran.
    if (result.detail.detail.mcp) event.tool_name = result.detail.name;
  } else if (state.format === "claude-code") {
    const detail = claudeToolDetail(name, input, result?.claude, state.context);
    if (detail) event.tool = detail;
  }
  if (sessionProviderDeclaration(state.format)?.history.questionnaire) {
    const history = questionHistory[state.format]?.(name, input, result);
    if (history) {
      event.questionnaire = history.value;
      if (history.images?.length) {
        event.images = history.images;
        event.attachment_count = history.images.length;
      }
    }
  }
  if (result?.children)
    event.tool = { ...(event.tool ?? { kind: "other" }), children: result.children };
  state.pending.push(event);
}
function result(
  state: EventState,
  id: string,
  status: string | null,
  duration: number | null,
  turn: string | null,
  claude?: ClaudeToolResult,
): ToolResult | undefined {
  if (!id) return;
  const key = hash(id),
    previous = state.tools.get(key),
    merged = mergeTurns(state, previous?.turn ?? null, turn),
    entry = previous ?? { status: null, duration: null, turn: null };
  entry.status ??= toolStatus(status);
  entry.duration ??= duration;
  entry.turn = merged;
  if (claude && !entry.claude) {
    entry.claude = claude;
    entry.bytes = (entry.bytes ?? 0) + claudeToolResultBytes(claude);
  }
  state.tools.set(key, entry);
  remember(state, 1, key);
  return entry;
}
function openCall(state: EventState, key: string, turn: string | null): void {
  state.openCalls.delete(key);
  state.openCalls.set(key, turn);
  while (state.openCalls.size > MAX_OPEN_CALLS)
    state.openCalls.delete(state.openCalls.keys().next().value!);
}
function rememberItemRow(state: EventState, id: string): boolean {
  const key = hash(id);
  if (state.itemRows.has(key)) return false;
  state.itemRows.add(key);
  while (state.itemRows.size > MAX_ITEM_ROWS)
    state.itemRows.delete(state.itemRows.keys().next().value!);
  return true;
}
function itemMilliseconds(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
/**
 * One completed Codex thread item. An item with its call's identity
 * describes that call. Otherwise it is its own row; when exactly one call of
 * the same turn is still open (its output read, its start not yet), it ran
 * inside that call and is counted as its child. Ambiguity never guesses.
 */
function codexItem(
  state: EventState,
  offset: number,
  payload: any,
  timestamp: string | null,
  turn: string | null,
): void {
  const item = payload?.item;
  const normalized = codexItemTool(item, state.context);
  if (!normalized) return;
  const itemId = stringValue(item?.id) ?? "";
  const key = itemId ? hash(itemId) : "";
  const parent = key && state.openCalls.has(key) ? state.tools.get(key) : undefined;
  if (parent) {
    if (!parent.detail) {
      parent.detail = normalized;
      parent.status = normalized.status ?? parent.status;
      parent.duration ??= normalized.durationMs;
      parent.bytes = (parent.bytes ?? 0) + jsonBytes(normalized.detail);
    }
    return;
  }
  const rowId =
    itemId && Buffer.byteLength(itemId) <= 200 ? `codex-item:${itemId}` : `tool-${offset}-0`;
  if (!rememberItemRow(state, rowId)) return;
  if (turn !== null) {
    let wrapper: string | undefined;
    let count = 0;
    for (const [callKey, callTurn] of state.openCalls)
      if (callTurn === turn && ++count === 1) wrapper = callKey;
    const entry = count === 1 && wrapper ? state.tools.get(wrapper) : undefined;
    if (entry) entry.children = (entry.children ?? 0) + 1;
  }
  const started = itemMilliseconds(payload?.started_at_ms),
    completed = itemMilliseconds(payload?.completed_at_ms);
  const event: ConversationEvent = {
    id: rowId,
    kind: "tool-summary",
    timestamp: timestamp ?? (completed !== null ? new Date(completed).toISOString() : null),
    content: null,
    tool_name: normalized.name,
    tool_status: normalized.status,
    duration_ms:
      normalized.durationMs ??
      (started !== null && completed !== null && completed >= started ? completed - started : null),
    attachment_count: 0,
    truncated: false,
    tool: normalized.detail,
  };
  if (turn !== null) event.turn_id = turn;
  state.pending.push(event);
}
/**
 * Codex in Plan mode wraps the plan in `<proposed_plan>` lines. The live view gets the plan as
 * its own item without them; history would otherwise show the tags as text.
 */
function withoutPlanTags(text: string): string {
  if (!text.includes("<proposed_plan>")) return text;
  const stripped = text.replace(/^[ \t]*<\/?proposed_plan>[ \t]*(?:\r?\n|$)/gm, "").trim();
  return stripped || text;
}
function turnEnd(payload: any, outcome: ConversationTurnMeta["outcome"]): ConversationTurnMeta {
  const meta: ConversationTurnMeta = {
    outcome:
      outcome === "completed" && payload?.error !== undefined && payload?.error !== null
        ? "failed"
        : outcome,
  };
  const duration = payload?.duration_ms ?? payload?.durationMs;
  if (typeof duration === "number" && Number.isSafeInteger(duration) && duration >= 0)
    meta.duration_ms = duration;
  return meta;
}
/** Attach a pending turn end to the turn's last item, the first one read after it. */
function attachTurnMeta(state: EventState, from: number): void {
  const pending = state.turnMeta;
  if (!pending) return;
  for (let index = from; index < state.pending.length; index++) {
    const event = state.pending[index]!;
    if (event.kind === REMOTE_CONVERSATION_EVENTS.compactionBoundary.kind) continue;
    if (state.format === "claude-code") {
      // Claude records the duration after the turn's final reply.
      if (event.kind !== "agent-message") continue;
    } else if (pending.turn) {
      if (event.turn_id && event.turn_id !== pending.turn) {
        state.turnMeta = null;
        return;
      }
      if (!event.turn_id && (state.candidateTurn !== pending.turn || state.associationWarning))
        continue;
    }
    event.turn_meta = pending.meta;
    state.turnMeta = null;
    return;
  }
}
function applyTurn(state: EventState, page: ConversationEvent[], turn: string): void {
  if (state.associationWarning) return;
  const events = [...page.slice(Math.min(state.turnRangeStart, page.length)), ...state.pending];
  if (events.some((event) => event.turn_id && event.turn_id !== turn)) {
    state.associationWarning = true;
    return;
  }
  for (const event of events)
    if (event.kind !== REMOTE_CONVERSATION_EVENTS.compactionBoundary.kind) event.turn_id ??= turn;
}
function boundary(
  state: EventState,
  kind: "complete" | "context" | "start",
  turn: string | null,
  page: ConversationEvent[],
): void {
  if (turn === null) {
    state.candidateTurn = null;
    state.turnRangeStart = page.length;
    return;
  }
  if (kind === "complete") {
    state.candidateTurn = turn;
    state.turnRangeStart = page.length;
    return;
  }
  if (state.candidateTurn && state.candidateTurn !== turn) {
    state.associationWarning = true;
    state.candidateTurn = null;
  } else {
    applyTurn(state, page, turn);
    if (kind === "context") state.candidateTurn = turn;
  }
  if (kind === "start") state.candidateTurn = null;
  state.turnRangeStart = page.length;
}
const internalPrefixes = [
  "<path>",
  "<content>",
  "<recommended_plugins>",
  "<available_skills>",
  "<app-context>",
  "<skills_instructions>",
  "<environment_context>",
  "# AGENTS.md instructions",
];
function injected(content: any): boolean {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(
      (block) =>
        ["text", "input_text"].includes(block?.type) &&
        typeof block?.text === "string" &&
        internalPrefixes.some((prefix) =>
          block.text.replace(/^\p{White_Space}+/u, "").startsWith(prefix),
        ),
    )
  );
}
/** Text-only user row written by bridge versions that set `isMeta`. */
function agentKibTurnMessage(row: any): boolean {
  return (
    row?.type === "user" &&
    row.isMeta === true &&
    row?.origin?.kind === "plugin" &&
    row.origin.name === "agentkib-bridge" &&
    Array.isArray(row?.message?.content) &&
    row.message.content.every((block: any) => block?.type === "text")
  );
}
function claudeCommandMarkup(text: string): boolean {
  return ["<local-command-", "<command-name>", "<command-message>"].some((prefix) =>
    text.replace(/^\p{White_Space}+/u, "").startsWith(prefix),
  );
}

/** User prompts and local commands open turns. Mid-turn inputs and tool results do not. */
export function claudeTurnStart(row: any, offset: number): string | undefined {
  if (row?.isSidechain || row?.isCompactSummary || (row?.isMeta && !agentKibTurnMessage(row)))
    return undefined;
  const id = () => normalizedTurn(row.uuid) ?? normalizedTurn(row.message?.id) ?? `event-${offset}`;
  if (row.type === "system" && row.subtype === "local_command") {
    const text = claudeLocalCommandText(row);
    const command = claudeCommandInvocation(text) ?? text.trim();
    return command.startsWith("/") ? id() : undefined;
  }
  if (row.type !== "user" || (row.message?.role && row.message.role !== "user")) return undefined;
  const content = row.message?.content;
  const blocks = Array.isArray(content) ? content : [];
  if (blocks.some((block) => block?.type === "tool_result")) return undefined;
  const text = messageText(content);
  const attachments = blocks.some((block) => block?.type === "image" || block?.type === "document");
  if (text && claudeCommandOutput(text) !== null) return undefined;
  if (hasText(text) && (claudeCommandInvocation(text) || !claudeCommandMarkup(text))) return id();
  return attachments ? id() : undefined;
}
const codexEvents = new Set([
  "task_started",
  "task_complete",
  "turn_aborted",
  "context_compacted",
  "item_completed",
  "user_message",
  "agent_message",
  "exec_command_end",
  "patch_apply_end",
]);
const codexItems = new Set([
  "message",
  "function_call",
  "custom_tool_call",
  "function_call_output",
  "custom_tool_call_output",
  "web_search_call",
]);

/** The Codex records that contribute visible history or its turn boundaries. */
function isCodexHistoryRecord(row: unknown): boolean {
  if (!row || typeof row !== "object" || !("type" in row)) return false;
  if (row.type === "turn_context") return true;
  if (row.type !== "event_msg" && row.type !== "response_item") return false;
  const payload = "payload" in row ? row.payload : null;
  return (
    !!payload &&
    typeof payload === "object" &&
    "type" in payload &&
    typeof payload.type === "string" &&
    (row.type === "event_msg" ? codexEvents : codexItems).has(payload.type)
  );
}

const claudeHistoryTypes = new Set(["user", "assistant", "system", "attachment"]);
const codexHistoryTypes = new Set(["event_msg", "response_item", "turn_context"]);
const logRowHeader =
  /^\{\s*(?:"timestamp"\s*:\s*"[^"\\]*"\s*,\s*)?"type"\s*:\s*"([^"\\]+)"(?:\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"([^"\\]+)")?/;

type HistoryRules = {
  types: ReadonlySet<string>;
  payloadTypes?: ReadonlyMap<string, ReadonlySet<string>>;
  include(row: any): boolean;
  turnStart(row: any, offset: number): string | number | undefined;
  /** Visible items between anchors inherit the ID of the older, opening record. */
  groupByOpeningRecord?: true;
};

export const nativeHistoryRules: Partial<Record<HistoryFormat, HistoryRules>> = {
  codex: {
    types: codexHistoryTypes,
    payloadTypes: new Map([
      ["event_msg", codexEvents],
      ["response_item", codexItems],
    ]),
    include: isCodexHistoryRecord,
    turnStart: (row, offset) =>
      row.type === "event_msg" && row.payload?.type === "task_started"
        ? (recordTurn(row, row.payload) ?? offset)
        : undefined,
  },
  "claude-code": {
    types: claudeHistoryTypes,
    include: (row) => claudeHistoryTypes.has(row?.type),
    turnStart: claudeTurnStart,
    groupByOpeningRecord: true,
  },
};

/** Only a canonical leading discriminator is conclusive. Other orders use the JSON parser. */
export function unknownHistoryHeader(bytes: Buffer, rules: HistoryRules): boolean {
  const match = logRowHeader.exec(bytes.toString("utf8", 0, 256));
  if (!match) return false;
  const [, kind, subtype] = match;
  return (
    !rules.types.has(kind!) ||
    (subtype !== undefined && rules.payloadTypes?.get(kind!)?.has(subtype) === false)
  );
}

export function parseEventRecord(
  state: EventState,
  offset: number,
  row: any,
  page: ConversationEvent[],
  images: ConversationImage[] = [],
  endOffset?: number,
  toolOutput?: TranscriptToolOutput,
): string | number | undefined {
  const rules = nativeHistoryRules[state.format];
  const start = rules?.turnStart(row, offset);
  const from = state.pending.length;
  parseRecord(state, offset, row, page, images, endOffset, toolOutput);
  if (rules?.groupByOpeningRecord && row.isSidechain === true) {
    // A visible branch in the same file cannot borrow a main-thread opener.
    if (state.pending.length > from) state.turnRangeStart = page.length + state.pending.length;
    return start;
  } else if (rules?.groupByOpeningRecord && typeof start === "string") {
    // In reverse order the turn is proven only after reaching its opening row.
    // Index the page and pending queue as one range, so a page cut is not a turn cut.
    for (let index = state.turnRangeStart; index < page.length; index++) {
      const event = page[index]!;
      if (event.kind !== REMOTE_CONVERSATION_EVENTS.compactionBoundary.kind) event.turn_id = start;
    }
    for (
      let index = Math.max(0, state.turnRangeStart - page.length);
      index < state.pending.length;
      index++
    ) {
      const event = state.pending[index]!;
      if (event.kind !== REMOTE_CONVERSATION_EVENTS.compactionBoundary.kind) event.turn_id = start;
    }
    state.turnRangeStart = page.length + state.pending.length;
    state.turnMeta = null;
  }
  attachTurnMeta(state, from);
  return start;
}
function parseRecord(
  state: EventState,
  offset: number,
  row: any,
  page: ConversationEvent[],
  images: ConversationImage[],
  endOffset: number | undefined,
  toolOutput: TranscriptToolOutput | undefined,
): void {
  if (state.format !== "codex" && state.format !== "claude-code") {
    for (const event of compatibleEvents(state.format, offset, row)) state.pending.push(event);
    return;
  }
  const timestamp = jsonTimestamp(row?.timestamp);
  if (state.format === "claude-code") {
    if (row?.type === "attachment") {
      const text = messageText(claudeInsertedInput(row.attachment));
      const id =
        typeof row.uuid === "string" && claudeMessageIdPattern.test(row.uuid)
          ? row.uuid
          : undefined;
      const source = id && claudeInsertedInputRequest(row);
      if (hasText(text))
        message(
          state,
          offset,
          "user-message",
          timestamp,
          text,
          0,
          true,
          null,
          undefined,
          page,
          id,
          undefined,
          {
            clientUserMessageId: source && claudeMessageIdPattern.test(source) ? source : undefined,
          },
        );
      return;
    }
    if (row?.type === "system" && row?.subtype === "compact_boundary") {
      if (row.isSidechain !== true) {
        const uuid = stringValue(row.uuid);
        const id = uuid && claudeMessageIdPattern.test(uuid) ? uuid : offset;
        state.pending.push(
          compactionBoundaryEvent(
            `claude-compaction:${id}`,
            timestamp,
            row.compactMetadata?.trigger,
          ),
        );
      }
      return;
    }
    if (row?.type === "system" && row?.subtype === "turn_duration") {
      if (row.isSidechain || row.isCompactSummary || row.isMeta) return;
      // Unassigned records newer than this end marker cannot belong to its turn.
      state.turnRangeStart = page.length + state.pending.length;
      state.turnMeta = { turn: null, meta: turnEnd(row, "completed") };
      return;
    }
    const content = row?.message?.content;
    // The CLI's own context, such as an expanded skill prompt, stays hidden. A
    // result-only row can still supply the output of its matching tool call.
    // Human messages from the terminal bridge retain their existing exception.
    const hiddenMeta = row?.isMeta === true && !agentKibTurnMessage(row);
    if (
      hiddenMeta &&
      !(
        row.type === "user" &&
        Array.isArray(content) &&
        content.some((block) => block?.type === "tool_result") &&
        content.every((block) => block?.type === "tool_result" || block?.type === "image")
      )
    )
      return;
    // The CLI's notice that a background task ended, which starts a turn of its own: a line of
    // the CLI's, as Claude Code shows it, not the person's message.
    const notification = row ? claudeTaskNotification(row) : null;
    if (notification !== null) {
      if (!hasText(notification)) return;
      const from = state.pending.length;
      message(
        state,
        offset,
        "agent-message",
        timestamp,
        notification,
        0,
        true,
        null,
        undefined,
        page,
        typeof row.uuid === "string" && claudeMessageIdPattern.test(row.uuid)
          ? row.uuid
          : `event-${offset}`,
      );
      markCliOutput(state.pending.slice(from));
      return;
    }
    if (row?.type === "system" && row?.subtype === "local_command") {
      // A local command's output, with the uuid of its live frame, or a command the CLI does
      // not offer in print mode, recorded as typed (`/help`).
      const text = claudeLocalCommandText(row);
      const output = claudeCommandOutput(text);
      const typed = output === null ? (claudeCommandInvocation(text) ?? text.trim()) : null;
      const id =
        typeof row.uuid === "string" && claudeMessageIdPattern.test(row.uuid)
          ? row.uuid
          : `event-${offset}`;
      if (output) {
        const from = state.pending.length;
        message(
          state,
          offset,
          "agent-message",
          timestamp,
          output,
          0,
          true,
          null,
          undefined,
          page,
          id,
        );
        markCliOutput(state.pending.slice(from));
      } else if (typed?.startsWith("/"))
        message(
          state,
          offset,
          "user-message",
          timestamp,
          typed,
          0,
          true,
          null,
          undefined,
          page,
          id,
        );
      return;
    }
    if (!["user", "assistant"].includes(row?.type) || row?.isCompactSummary === true) return;
    const rowEvents: Array<{ index: number; event: ConversationEvent }> = [];
    // The structured result describes the row's only tool result.
    const results = Array.isArray(content)
      ? content.filter((block) => block?.type === "tool_result").length
      : 0;
    // Only a result-only user message can lend its inline images to a question.
    const answerImages =
      images.length &&
      row.type === "user" &&
      results === 1 &&
      Array.isArray(content) &&
      content.every((block) => block?.type === "tool_result" || block?.type === "image")
        ? images
        : [];
    let attachedToAnswer = false;
    if (Array.isArray(content))
      // History is parsed newest-first and reversed before delivery, so queue
      // this message's blocks in reverse to preserve their native order.
      for (let index = content.length - 1; index >= 0; index--) {
        const block = content[index];
        if (block?.type === "tool_result") {
          const structured = results === 1 ? (row.toolUseResult ?? row.tool_use_result) : undefined;
          const questionnaire =
            row.type !== "user" || block.is_error === true
              ? undefined
              : claudeQuestionHistoryResult(structured, block.content, answerImages);
          const entry = result(
            state,
            stringValue(block.tool_use_id) ?? "",
            block.is_error === true ? "failed" : "completed",
            null,
            null,
            claudeToolResult(structured, block.content),
          );
          if (entry && questionnaire && !entry.questionnaire) {
            entry.questionnaire = questionnaire;
            entry.bytes = (entry.bytes ?? 0) + jsonBytes(questionnaire);
            attachedToAnswer = questionnaire.images.length > 0;
          }
        } else if (block?.type === "tool_use") {
          const pendingCount = state.pending.length;
          const id = stringValue(block.id) ?? "";
          tool(
            state,
            offset,
            index,
            id,
            stringValue(block.name) ?? "tool",
            timestamp,
            "started",
            null,
            id && id.length <= 256 ? id : undefined,
            block.input,
          );
          if (state.pending.length > pendingCount)
            rowEvents.push({ index, event: state.pending.pop()! });
        }
      }
    const kind =
      (stringValue(row?.message?.role) ?? row.type) === "assistant"
        ? "agent-message"
        : "user-message";
    const nativeId = [row?.uuid, row?.message?.id].find(
      (value) => typeof value === "string" && claudeMessageIdPattern.test(value),
    );
    const messageId = nativeId ?? `event-${offset}`;
    const attachments = Array.isArray(content)
      ? content.filter((block) => ["image", "document"].includes(block?.type)).length
      : 0;
    const text = messageText(content);
    // The CLI's own assistant text, such as an API error, names this model.
    const synthetic = kind === "agent-message" && row?.message?.model === "<synthetic>";
    const stopReason = row.type === "assistant" && !synthetic ? row.message?.stop_reason : null;
    // Claude records each streamed block separately, with the API response's stop reason.
    const messagePhase =
      stopReason === "tool_use"
        ? "commentary"
        : stopReason === "end_turn"
          ? "final_answer"
          : undefined;
    const canShowUpdate =
      row.type === "assistant" &&
      row.message?.role === "assistant" &&
      row.thinkingDisplay === "updates" &&
      !row.isMeta &&
      !row.isSidechain &&
      !row.isVirtual &&
      !row.isSynthetic &&
      row.parent_tool_use_id == null &&
      row.parentToolUseId == null &&
      !synthetic;
    if (kind === "agent-message" && Array.isArray(content) && !claudeCommandMarkup(text ?? "")) {
      for (let index = content.length - 1; index >= 0; index--) {
        const block = content[index];
        const update = canShowUpdate ? claudeVisibleUpdate(block) : undefined;
        const body =
          update ??
          (["text", "input_text", "output_text"].includes(block?.type) ? block.text : undefined);
        if (typeof body !== "string" || !hasText(body) || claudeCommandMarkup(body)) continue;
        const pendingCount = state.pending.length;
        message(
          state,
          offset,
          kind,
          timestamp,
          body,
          0,
          true,
          null,
          update === undefined ? messagePhase : "commentary",
          page,
          update === undefined
            ? index === 0
              ? messageId
              : `${messageId}:text:${index}`
            : `${messageId}:update:${index}`,
        );
        if (state.pending.length > pendingCount) {
          const event = state.pending.pop()!;
          if (synthetic) markCliOutput([event]);
          if (update !== undefined) event.claude_update_summary = true;
          rowEvents.push({ index, event });
        }
      }
    } else {
      // A slash command reads as typed; `/compact` records its output as a user row.
      const invocation = kind === "user-message" && text ? claudeCommandInvocation(text) : null;
      const output =
        kind === "user-message" && text && !invocation ? claudeCommandOutput(text) : null;
      if (invocation || output) {
        const from = state.pending.length;
        message(
          state,
          offset,
          invocation ? "user-message" : "agent-message",
          timestamp,
          (invocation ?? output)!,
          0,
          true,
          null,
          undefined,
          page,
          messageId,
        );
        if (output) markCliOutput(state.pending.slice(from));
      } else if (
        output === null &&
        (hasText(text) || (!hiddenMeta && !attachedToAnswer && images.length > 0)) &&
        !claudeCommandMarkup(text ?? "")
      ) {
        const from = state.pending.length;
        message(
          state,
          offset,
          kind,
          timestamp,
          text ?? "",
          attachments,
          true,
          null,
          messagePhase,
          page,
          messageId,
          images,
        );
        if (synthetic) markCliOutput(state.pending.slice(from));
      }
    }
    if (
      images.length &&
      kind === "agent-message" &&
      Array.isArray(content) &&
      !claudeCommandMarkup(text ?? "")
    ) {
      const first = [...rowEvents]
        .sort((a, b) => a.index - b.index)
        .find(({ event }) => event.kind === kind && !event.claude_update_summary);
      if (first) {
        first.event.images = images;
        first.event.attachment_count = Math.max(first.event.attachment_count, attachments);
      } else if (!hasText(text))
        message(
          state,
          offset,
          kind,
          timestamp,
          "",
          attachments,
          true,
          null,
          messagePhase,
          page,
          messageId,
          images,
        );
    }
    // The file is read newest-first and the page is reversed before return.
    // Queue this row in reverse block order so text and tool items retain the
    // exact order of the native content array after that final reversal.
    if (rowEvents.length === 1 && !rowEvents[0]!.event.claude_update_summary) {
      const { event } = rowEvents[0]!;
      const identity = nativeClaudeBlockIdentity(
        state.claudeBlockSource,
        row,
        event.kind === "agent-message" ? "text" : "tool-use",
      );
      if (identity) event.block_identity = identity;
    }
    rowEvents.sort((left, right) => right.index - left.index);
    state.pending.push(...rowEvents.map(({ event }) => event));
    return;
  }
  const provenance = codexUserMessageProvenance(state, row, offset, endOffset);
  const payload = row?.payload,
    id = stringValue(payload?.call_id) ?? "",
    turn = recordTurn(row, payload);
  if (row?.type === "turn_context") {
    if (turn !== null && state.turnMeta?.turn !== turn) state.turnMeta = null;
    boundary(state, "context", turn, page);
    return;
  }
  if (row?.type === "event_msg" && payload?.type === "task_started") {
    const end = state.turnMeta;
    state.turnMeta = null;
    boundary(state, "start", turn, page);
    // If the matching start is reached without a visible item, retain the
    // explicit outcome as status alone. Never carry it into an older turn.
    if (end && turn !== null && end.turn === turn)
      state.pending.push(codexTurnEndEvent(turn, end.meta, end.timestamp ?? null));
    return;
  }
  if (row?.type === "event_msg" && ["task_complete", "turn_aborted"].includes(payload?.type)) {
    const outcome = payload.type === "turn_aborted" ? "aborted" : "completed";
    state.turnMeta = turn === null ? null : { turn, meta: turnEnd(payload, outcome), timestamp };
    if (turn !== null && outcome === "completed") {
      // A failed turn ends with Codex's own error text, its last row; the turn end goes on it.
      const text = codexErrorText(payload.error);
      if (text) state.pending.push(codexTurnErrorEvent(turn, text, timestamp));
    }
    boundary(state, "complete", turn, page);
    return;
  }
  // The two Codex history modes persist different completion markers. Both also
  // write a separate `compacted` checkpoint containing the replacement history.
  if (row?.type === "event_msg" && payload?.type === "context_compacted") {
    state.pending.push(compactionBoundaryEvent(`codex-compaction-at:${offset}`, timestamp));
    return;
  }
  if (row?.type === "event_msg" && payload?.type === "item_completed") {
    if (payload.item?.type === "ContextCompaction") {
      const nativeId = stringValue(payload.item.id);
      const id =
        nativeId && Buffer.byteLength(nativeId) <= 200
          ? `codex-compaction:${nativeId}`
          : `codex-compaction-at:${offset}`;
      if (rememberItemRow(state, id)) state.pending.push(compactionBoundaryEvent(id, timestamp));
      return;
    }
    codexItem(state, offset, payload, timestamp, normalizedTurn(payload.turn_id) ?? turn);
    return;
  }
  if (row?.type === "event_msg" && ["user_message", "agent_message"].includes(payload?.type)) {
    const content = typeof payload.message === "string" ? payload.message : "";
    if (typeof payload.message === "string" || images.length)
      message(
        state,
        offset,
        payload.type === "user_message" ? "user-message" : "agent-message",
        timestamp,
        payload.type === "agent_message" ? withoutPlanTags(content) : content,
        (Array.isArray(payload.images) ? payload.images.length : 0) +
          (Array.isArray(payload.local_images) ? payload.local_images.length : 0),
        true,
        turn,
        phase(payload),
        page,
        `event-${offset}`,
        images,
        provenance,
      );
  } else if (row?.type === "response_item" && payload?.type === "message") {
    if (!["user", "assistant"].includes(payload.role)) return;
    const content = payload.content,
      raw = messageText(content),
      text = raw !== null && payload.role === "assistant" ? withoutPlanTags(raw) : raw;
    if (text === null && !images.length) return;
    const injectedTurn = payload.internal_chat_message_metadata_passthrough?.turn_id;
    if (payload.role === "user" && typeof injectedTurn === "string") {
      const key = hash(injectedTurn);
      if (injected(content)) {
        if (state.visibleTurns.has(key)) return;
        state.associationWarning = true;
      } else {
        state.visibleTurns.add(key);
        remember(state, 3, key);
      }
    }
    // The assistant ResponseItem carries the native item ID. The managed
    // reader still requires the same ID, turn and role in the ledger.
    const assistantItemId =
      state.context.codexManagedMessageIds && payload.role === "assistant"
        ? boundedCodexId(payload.id)
        : undefined;
    message(
      state,
      offset,
      payload.role === "user" ? "user-message" : "agent-message",
      timestamp,
      text ?? "",
      Array.isArray(content)
        ? content.filter((block) => ["input_image", "image", "document"].includes(block?.type))
            .length
        : 0,
      false,
      turn,
      payload.role === "assistant" ? phase(payload) : undefined,
      page,
      `event-${offset}`,
      images,
      assistantItemId && turn
        ? { codexManagedMessage: { itemId: assistantItemId, turnId: turn } }
        : provenance,
    );
  } else if (
    row?.type === "response_item" &&
    ["function_call", "custom_tool_call"].includes(payload?.type)
  ) {
    const name = stringValue(payload.name) ?? "tool";
    const functionCall = payload.type === "function_call";
    const matched = functionCall && id ? state.tools.get(hash(id)) : undefined;
    const output = matched?.nativeOutput;
    if (
      matched &&
      output &&
      toolOutput &&
      !matched.detail &&
      (turn === null || output.turn === null || turn === output.turn)
    ) {
      matched.detail = toolOutput.detail(name, payload.namespace, output.text);
    }
    tool(
      state,
      offset,
      0,
      id,
      name,
      timestamp,
      stringValue(payload.status),
      turn,
      undefined,
      functionCall
        ? codexQuestionnaireInput(name, payload.arguments, payload.namespace)
        : undefined,
    );
  } else if (
    row?.type === "response_item" &&
    ["function_call_output", "custom_tool_call_output"].includes(payload?.type)
  ) {
    const entry = result(state, id, "completed", null, turn);
    if (entry && payload.type === "function_call_output") {
      const answers = !entry.codexAnswers && codexQuestionnaireOutput(payload.output);
      if (answers) {
        entry.codexAnswers = answers;
        entry.bytes = (entry.bytes ?? 0) + jsonBytes(answers);
      }
    }
    if (entry && toolOutput && entry.nativeOutput !== null) {
      const output =
        payload.type === "function_call_output" ? toolOutput.readOutput(payload.output) : undefined;
      rememberNativeOutput(entry, output, turn);
    }
    if (id) openCall(state, hash(id), turn);
  } else if (
    row?.type === "event_msg" &&
    ["exec_command_end", "patch_apply_end"].includes(payload?.type)
  ) {
    const status =
        stringValue(payload.status) ??
        (typeof payload.success === "boolean" ? (payload.success ? "completed" : "failed") : null),
      duration =
        typeof payload.duration === "number"
          ? Math.min(
              Number(18446744073709551615n),
              Math.max(0, Math.trunc(payload.duration * 1000)),
            )
          : null;
    result(state, id, status, duration, turn);
    tool(
      state,
      offset,
      0,
      id,
      payload.type === "exec_command_end" ? "shell" : "apply_patch",
      timestamp,
      status,
      turn,
    );
  } else if (row?.type === "response_item" && payload?.type === "web_search_call")
    tool(state, offset, 0, "", "web_search", timestamp, stringValue(payload.status), turn);
}
