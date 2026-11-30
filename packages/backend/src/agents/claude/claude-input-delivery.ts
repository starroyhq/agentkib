import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import { claudeTurnStart } from "../../session-event-parser";
import { messageText } from "../../session-events";
import type { SessionLogSnapshot } from "../../session-log-reader";
import { completeClaudeTail, readVerifiedClaudeTail } from "./claude-terminal-turn-evidence";
import {
  claudeInputReadBytesAvailable,
  createClaudeInputReadBudget,
  readClaudeInputBytes,
  scanClaudeMarkedRange,
  type ClaudeInputReadBudget,
  type ClaudeMarkedInputRead,
} from "./claude-transcript-mark";
export {
  captureClaudeTranscriptMark,
  claudeInputReadBytesAvailable,
  createClaudeInputReadBudget,
  type ClaudeInputReadBudget,
  type ClaudeTranscriptMark,
} from "./claude-transcript-mark";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type ClaudeInputRequest = { requestId: string; kind: "send" | "steer" };
type TerminalInputIdentity = { messageId?: string; inputHash?: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nativeUserInput(value: unknown): boolean {
  const message = record(value);
  if (message?.role !== "user") return false;
  const { content } = message;
  return typeof content === "string"
    ? content.length > 0
    : Array.isArray(content) &&
        content.length > 0 &&
        content.every((block) => {
          const type = record(block)?.type;
          return typeof type === "string" && type !== "tool_result";
        });
}

function decodeNativeRow(bytes: Buffer, decoder: TextDecoder, nativeId: string) {
  try {
    const row = record(JSON.parse(decoder.decode(bytes)));
    return row &&
      row.sessionId === nativeId &&
      !row.isSidechain &&
      !row.isCompactSummary &&
      !row.isSynthetic
      ? row
      : undefined;
  } catch {
    // Only an intact JSONL record can prove delivery.
    return undefined;
  }
}

function matchingSdkInput(
  row: Record<string, unknown>,
  candidates: ReadonlyMap<string, ClaudeInputRequest["kind"]>,
) {
  if (row.entrypoint !== "sdk-cli" || row.isMeta) return undefined;
  if (
    row.type === "user" &&
    typeof row.uuid === "string" &&
    candidates.has(row.uuid) &&
    nativeUserInput(row.message)
  )
    return row.uuid;
  if (row.type !== "attachment" || typeof row.uuid !== "string" || !uuid.test(row.uuid)) return;
  const attachment = record(row.attachment);
  if (
    attachment?.type === "queued_command" &&
    attachment.commandMode === "prompt" &&
    !attachment.isMeta &&
    !attachment.promptRewritten &&
    typeof attachment.source_uuid === "string" &&
    candidates.get(attachment.source_uuid) === "steer"
  )
    return attachment.source_uuid;
}

/** Digest the native text supplied to the bridge, without storing prompt content. */
export function claudeTerminalInputHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function matchingTerminalInput(
  row: Record<string, unknown>,
  request: ClaudeInputRequest,
  terminal: TerminalInputIdentity,
  markedRange: boolean,
): boolean {
  if (row.entrypoint === "sdk-cli") return false;
  const origin = record(row.origin);
  // Compatibility: Recognize a bridge steer written as a user row with plugin metadata.
  const bridgeSteer =
    request.kind === "steer" &&
    row.isMeta === true &&
    origin?.kind === "plugin" &&
    origin.name === "agentkib-bridge";
  const user = row.type === "user" && (!row.isMeta || bridgeSteer) && nativeUserInput(row.message);
  if (terminal.messageId !== undefined) {
    if (row.uuid !== terminal.messageId) return false;
    if (user) return true;
    const note = record(row.attachment);
    return (
      request.kind === "steer" &&
      row.type === "attachment" &&
      note?.type === "plugin_note" &&
      note.plugin === "agentkib-bridge" &&
      Array.isArray(note.content) &&
      note.content.length > 0 &&
      note.content.every((text) => typeof text === "string")
    );
  }
  // Compatibility: Check older terminal plugins using the marked input hash.
  if (!markedRange || !terminal.inputHash || !user || (!bridgeSteer && !claudeTurnStart(row, 0)))
    return false;
  const text = messageText(record(row.message)?.content);
  return text !== null && claudeTerminalInputHash(text) === terminal.inputHash;
}

/** Byte search across a line without copying large lines that do not contain the ID. */
function containsBytes(parts: readonly Buffer[], needle: Buffer): boolean {
  let suffix: Buffer = Buffer.alloc(0);
  for (const part of parts) {
    if (part.includes(needle)) return true;
    const joined = suffix.length
      ? Buffer.concat([suffix, part.subarray(0, needle.length - 1)])
      : part;
    if (suffix.length && joined.includes(needle)) return true;
    suffix =
      part.length >= needle.length - 1
        ? part.subarray(-(needle.length - 1))
        : joined.subarray(-(needle.length - 1));
  }
  return false;
}

function budgetedTail(log: SessionLogSnapshot, size: number, budget: ClaudeInputReadBudget) {
  return completeClaudeTail(
    {
      ...log,
      readCurrent: (...args) => readClaudeInputBytes(log, budget, ...args),
    },
    size,
  );
}

/** Positive delivery only. Even a stable, fully scanned range may be missing a dispatched input. */
export async function readClaudeInputDelivery(
  transcript: string,
  nativeId: string,
  request: ClaudeInputRequest & { terminal?: TerminalInputIdentity },
  options: { mark?: unknown; budget?: ClaudeInputReadBudget } = {},
): Promise<ClaudeMarkedInputRead> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const candidates = new Map([[request.requestId, request.kind]]);
  const proofId = request.terminal ? request.terminal.messageId : request.requestId;
  const needle = proofId && uuid.test(proofId) ? Buffer.from(proofId) : undefined;
  const hash = request.terminal?.inputHash;
  const canMatchHash =
    request.terminal?.messageId === undefined && !!hash && /^[a-f0-9]{64}$/.test(hash);
  if (!needle && !canMatchHash) return { status: "unconfirmed", coverage: "unknown" };
  const budget = options.budget ?? createClaudeInputReadBudget();
  if (!claudeInputReadBytesAvailable(budget)) return { status: "unconfirmed", coverage: "partial" };
  const match = (parts: readonly Buffer[], markedRange: boolean) => {
    const byHash = markedRange && canMatchHash;
    if (!(needle && containsBytes(parts, needle)) && !byHash) return false;
    // The text hash matches user rows only. Bound the discriminator read before
    // allocating or JSON-decoding data while scanning a long range.
    if (byHash && !/"type"\s*:\s*"user"/.test(parts[0]!.toString("utf8", 0, 1024))) return false;
    const row = decodeNativeRow(
      parts.length === 1 ? parts[0]! : Buffer.concat(parts),
      decoder,
      nativeId,
    );
    return (
      row !== undefined &&
      (request.terminal
        ? matchingTerminalInput(row, request, request.terminal, markedRange)
        : matchingSdkInput(row, candidates) !== undefined)
    );
  };
  const marked = await scanClaudeMarkedRange(
    transcript,
    nativeId,
    options.mark,
    [request.requestId, request.kind, request.terminal?.messageId, request.terminal?.inputHash],
    (line) => match(line, true),
    budget,
  );
  if (marked !== "fallback") return marked;
  if (needle && claudeInputReadBytesAvailable(budget)) {
    const found = await readVerifiedClaudeTail(transcript, async (log, stat) => {
      for await (const line of budgetedTail(log, Number(stat.size), budget))
        if (line.length && match([line], false)) return true;
      return false;
    });
    if (found) return { status: "delivered", coverage: "complete" };
  }
  return {
    status: "unconfirmed",
    coverage: claudeInputReadBytesAvailable(budget) ? "unknown" : "partial",
  };
}

/** Positive delivery proof from a stable SDK transcript, before or after a native answer. */
export async function readClaudeDeliveredInputs(
  transcript: string,
  nativeId: string,
  requests: readonly ClaudeInputRequest[],
  budget = createClaudeInputReadBudget(),
): Promise<ReadonlySet<string> | undefined> {
  const candidates = new Map(
    requests
      .filter(({ requestId }) => uuid.test(requestId))
      .map(({ requestId, kind }) => [requestId, kind]),
  );
  if (candidates.size === 0) return new Set();
  if (!claudeInputReadBytesAvailable(budget)) return undefined;
  const needles = [...candidates.keys()].map((id) => Buffer.from(id));
  return readVerifiedClaudeTail(transcript, async (log, version) => {
    const found = new Set<string>();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let hasCompleteTail = false;
    for await (const line of budgetedTail(log, Number(version.size), budget)) {
      hasCompleteTail = true;
      if (line.length === 0) continue;
      // Most records cannot carry a matching UUID. Skip them before decoding.
      if (!needles.some((id) => line.includes(id))) continue;
      const row = decodeNativeRow(line, decoder, nativeId);
      const delivered = row && matchingSdkInput(row, candidates);
      if (delivered) found.add(delivered);
      if (found.size === candidates.size) break;
    }
    // No rows includes an unfinished tail. A miss in a complete bounded tail is
    // still absence of proof, never proof that the request did not dispatch.
    return hasCompleteTail ? found : undefined;
  });
}
