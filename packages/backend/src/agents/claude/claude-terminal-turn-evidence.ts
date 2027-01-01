import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { isReparseOrSymlinkAsync } from "../../native-files";
import { nativeHistoryRules, unknownHistoryHeader } from "../../session-event-parser";
import { hasText, messageText } from "../../session-events";
import {
  openSessionLog,
  SESSION_LOG_BLOCK_BYTES,
  sessionLogIdentity,
  type SessionLogSnapshot,
} from "../../session-log-reader";
import { observeClaudeTranscriptLog } from "../../sessions/claude-source-observation";
import { claudeNativeFailure } from "./claude-native-failure";
import { sameClaudeTranscript } from "./claude-transcript-proof";

export const MAX_CLAUDE_TAIL_BYTES = 4 * 1024 * 1024;
// Model inheritance may follow a main-thread chain beyond the normal 4 MiB
// tail. Read at most 16 MiB in 64 KiB blocks and wait at most one second for
// the proof. Leave display, delivery and completion evidence on the 4 MiB tail.
const MAX_CLAUDE_MODEL_LOOKBACK_BYTES = 16 * 1024 * 1024;
// Limit one synchronous decode and JSON parse independently of the lookback and its deadline.
const MAX_CLAUDE_MODEL_RECORD_BYTES = 512 * 1024;
const CLAUDE_MODEL_LOOKBACK_MS = 1_000;
const MAX_CACHED_TURNS = 32;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const claudeHistory = nativeHistoryRules["claude-code"]!;
const { turnStart } = claudeHistory;

export interface ClaudeTerminalTurnEvidence {
  transcriptIdentity: string;
  promptId: string;
  completed: boolean;
}

type Link = { parentId: string; order: number };
type Node = Link & {
  kind: "attachment" | "message" | "answer" | "failure";
  assistant?: boolean;
  model?: string;
};
type NativeTurn = Omit<ClaudeTerminalTurnEvidence, "transcriptIdentity">;
const evidenceCache = new Map<string, { version: BigIntStats; turn: NativeTurn }>();

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function uuid(value: unknown): string | undefined {
  return typeof value === "string" && uuidPattern.test(value) ? value : undefined;
}

export async function* completeClaudeTail(
  log: SessionLogSnapshot,
  size: number,
  {
    maxBytes = MAX_CLAUDE_TAIL_BYTES,
    maxLineBytes = Number.POSITIVE_INFINITY,
    checkBudget,
  }: { maxBytes?: number; maxLineBytes?: number; checkBudget?: () => void } = {},
): AsyncGenerator<Buffer> {
  const floor = Math.max(0, size - maxBytes);
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  const checkLine = (bytes: number) => {
    // An unread row may be a newer prompt or a required ancestor. Abandon the proof.
    if (bytes > maxLineBytes) throw new RangeError("Claude transcript line exceeds read budget");
  };
  for (let end = size; end > floor;) {
    const start = Math.max(
      floor,
      Math.floor((end - 1) / SESSION_LOG_BLOCK_BYTES) * SESSION_LOG_BLOCK_BYTES,
    );
    const block = Buffer.allocUnsafe(end - start);
    let filled = 0;
    while (filled < block.length) {
      checkBudget?.();
      // Share the descriptor with other readers, while proving this version from its current bytes.
      const { bytesRead } = await log.readCurrent(
        block,
        filled,
        block.length - filled,
        start + filled,
        start === 0
          ? (count) => log.observeOpeningBytes?.(0, block.subarray(0, filled + count))
          : undefined,
      );
      if (!bytesRead) {
        if (checkBudget) throw new Error("Incomplete Claude model evidence read");
        return;
      }
      filled += bytesRead;
    }
    // An unfinished newer prompt could otherwise make an older completion look current.
    if (end === size && block.at(-1) !== 10) {
      if (checkBudget) throw new Error("Incomplete Claude model evidence row");
      return;
    }
    let boundary = block.length;
    while (boundary > 0) {
      checkBudget?.();
      const newline = block.lastIndexOf(10, boundary - 1);
      if (newline < 0) break;
      const line = block.subarray(newline + 1, boundary);
      const lineBytes = line.length + fragmentBytes;
      checkLine(lineBytes);
      yield fragments.length ? Buffer.concat([line, ...fragments.reverse()], lineBytes) : line;
      fragments = [];
      fragmentBytes = 0;
      boundary = newline;
    }
    if (boundary) {
      fragmentBytes += boundary;
      checkLine(fragmentBytes);
      fragments.push(block.subarray(0, boundary));
    }
    // Drop a line cut by the tail budget. Only byte zero gives the first line a boundary.
    if (start === 0 && fragments.length) yield Buffer.concat(fragments.reverse(), fragmentBytes);
    end = start;
  }
}

function completionNode(
  marker: Link,
  promptId: string,
  nodes: ReadonlyMap<string, Node>,
  kind: "answer" | "failure" = "answer",
) {
  let link = marker;
  let answer: Node | undefined;
  while (link.parentId !== promptId) {
    const parent = nodes.get(link.parentId);
    if (!parent || parent.order <= link.order) return;
    if (!answer && parent.kind !== "attachment") {
      if (parent.kind !== kind) return;
      answer = parent;
    }
    link = parent;
  }
  return answer;
}

/** The marker's answer may supply a model only when no other final answer shares its prompt. */
function uniqueCompletionModel(answer: Node, promptId: string, nodes: ReadonlyMap<string, Node>) {
  if (!answer.model) return;
  const connected = new Set([promptId]);
  for (const [id, node] of [...nodes].reverse()) {
    if (!connected.has(node.parentId)) continue;
    connected.add(id);
    if (
      node !== answer &&
      (node.kind === "answer" || (node.assistant && node.order < answer.order))
    )
      return;
  }
  return answer.model;
}

function actualClaudeModel(model: unknown): string | undefined {
  if (
    typeof model === "string" &&
    /^[^\s\p{Cc}]{1,128}$/u.test(model) &&
    !/^(?:default|best|inherit|opusplan)$/i.test(model)
  )
    return model;
}

async function latestTurn(
  lines: AsyncIterable<Buffer>,
  nativeId: string,
  {
    managed = false,
    acceptFailure = false,
    readModel = false,
  }: { managed?: boolean; acceptFailure?: boolean; readModel?: boolean } = {},
) {
  const nodes = new Map<string, Node>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let order = 0;
  let marker: Link | undefined;
  let sawNewerResponseOrEnd = false;
  let sawAssistant = false;
  let failure:
    | { marker: Link; details: NonNullable<ReturnType<typeof claudeNativeFailure>> }
    | undefined;
  for await (const line of lines) {
    const text = decoder.decode(line).trim();
    if (!text) continue;
    const row: unknown = JSON.parse(text);
    if (!object(row)) return undefined;
    if (row.sessionId !== nativeId || row.isSidechain || row.isCompactSummary) continue;
    if (
      readModel &&
      (row.agentId != null || row.parent_tool_use_id != null || row.parentToolUseId != null)
    )
      continue;
    const id = uuid(row.uuid);
    const parentId = uuid(row.parentUuid);
    order++;
    if (turnStart(row, 0) !== undefined) {
      // A known older bridge report opens a turn too, but metadata is not a proof of its start.
      if (
        row.type !== "user" ||
        row.isMeta ||
        !id ||
        nodes.has(id) ||
        (managed && row.entrypoint !== "sdk-cli") ||
        (readModel && (row.isSynthetic || !object(row.message) || row.message.role !== "user"))
      )
        return;
      const answer = marker && completionNode(marker, id, nodes);
      const model = readModel && answer && uniqueCompletionModel(answer, id, nodes);
      return {
        promptId: id,
        completed: answer !== undefined,
        ...(model && { model }),
        ...(failure && completionNode(failure.marker, id, nodes, "failure")
          ? { failure: failure.details }
          : {}),
      };
    }
    if (row.isMeta) continue;
    if (row.type === "system" && row.subtype === "turn_duration") {
      // The first completion boundary is the only candidate, even if its evidence is incomplete.
      if (!sawNewerResponseOrEnd && id && parentId && row.error == null)
        marker = { parentId, order };
      sawNewerResponseOrEnd = true;
      continue;
    }
    if (row.type !== "assistant" && row.type !== "user" && row.type !== "attachment") continue;
    if (!id || !parentId || nodes.has(id)) return undefined;
    const message = row.message;
    const answer =
      row.type === "assistant" &&
      row.isSynthetic !== true &&
      (!readModel || row.isApiErrorMessage !== true) &&
      (!managed || (row.entrypoint === "sdk-cli" && row.error == null)) &&
      object(message) &&
      message.role === "assistant" &&
      message.model !== "<synthetic>" &&
      message.stop_reason === "end_turn" &&
      hasText(messageText(message.content));
    const failed = acceptFailure && !sawAssistant && claudeNativeFailure(row);
    if (failed) failure = { marker: { parentId: id, order: order - 1 }, details: failed };
    if (row.type === "assistant") {
      sawAssistant = true;
      // The SDK transcript can end with an assistant reply and no turn_duration.
      if (managed && !sawNewerResponseOrEnd && answer) marker = { parentId: id, order: order - 1 };
      sawNewerResponseOrEnd = true;
    }
    nodes.set(id, {
      parentId,
      order,
      ...(readModel &&
        row.type === "assistant" && {
          assistant: true,
          model: answer && object(message) ? actualClaudeModel(message.model) : undefined,
        }),
      kind:
        row.type === "attachment"
          ? "attachment"
          : failed
            ? "failure"
            : answer
              ? "answer"
              : "message",
    });
  }
  return undefined;
}

/** Read only the current file version, including after a replace or a write during the read. */
export async function readVerifiedClaudeTail<T>(
  transcript: string,
  read: (log: SessionLogSnapshot, version: BigIntStats) => Promise<T | undefined>,
  checkBudget?: () => void,
): Promise<T | undefined> {
  const observer = observeClaudeTranscriptLog(transcript);
  try {
    const log = await (observer
      ? openSessionLog(transcript, observer)
      : openSessionLog(transcript));
    try {
      checkBudget?.();
      const before = await log.stat({ bigint: true });
      checkBudget?.();
      if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
      const result = await read(log, before);
      checkBudget?.();
      if (result === undefined) return undefined;
      const after = await log.stat({ bigint: true });
      checkBudget?.();
      const takePath = () => lstat(transcript, { bigint: true });
      const current = await (observer ? observer.sample("path", takePath) : takePath());
      checkBudget?.();
      if (
        !sameClaudeTranscript(before, after) ||
        !sameClaudeTranscript(before, current) ||
        (await isReparseOrSymlinkAsync(transcript, current))
      )
        return undefined;
      checkBudget?.();
      return result;
    } finally {
      await log.close();
    }
  } catch {
    // Missing files, partial writes and malformed records cannot establish a completion.
    return undefined;
  }
}

/** Read the latest main-thread prompt without requiring a native completion marker. */
export function readClaudeLatestPrompt(transcript: string, nativeId: string) {
  return readVerifiedClaudeTail(transcript, async (log, version) => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const line of completeClaudeTail(log, Number(version.size))) {
      const text = decoder.decode(line).trim();
      if (!text) continue;
      const row: unknown = JSON.parse(text);
      if (!object(row)) return;
      if (
        row.sessionId !== nativeId ||
        row.type !== "user" ||
        row.isMeta ||
        row.isSynthetic ||
        row.agentId != null ||
        row.parent_tool_use_id != null ||
        row.parentToolUseId != null ||
        !object(row.message) ||
        row.message.role !== "user" ||
        turnStart(row, 0) === undefined
      )
        continue;
      // An unidentifiable newer prompt cannot confirm an earlier plan.
      return uuid(row.uuid);
    }
  });
}

/** The terminal's latest prompt and explicit completion, from a stable bounded native tail. */
export async function readClaudeTerminalTurnEvidence(
  transcript: string,
  nativeId: string,
): Promise<ClaudeTerminalTurnEvidence | undefined> {
  const evidence = await readVerifiedClaudeTail(transcript, async (log, version) => {
    const transcriptIdentity = `${sessionLogIdentity(version)}:${version.birthtimeNs}`;
    const key = `${nativeId}\0${transcriptIdentity}`;
    const saved = evidenceCache.get(key);
    const turn =
      saved && sameClaudeTranscript(saved.version, version)
        ? saved.turn
        : await latestTurn(completeClaudeTail(log, Number(version.size)), nativeId);
    return turn && { turn, key, transcriptIdentity, version };
  });
  if (!evidence) return undefined;
  const { turn, key, transcriptIdentity, version } = evidence;
  evidenceCache.delete(key);
  if (evidenceCache.size >= MAX_CACHED_TURNS)
    evidenceCache.delete(evidenceCache.keys().next().value!);
  evidenceCache.set(key, { version, turn });
  return { ...turn, transcriptIdentity };
}

type ModelLink = { id: string; parentId: string; assistant: boolean; model?: string };

function modelOnMainChain(promptId: string, links: ModelLink[]): string | undefined {
  const connected = new Set([promptId]);
  let model: string | undefined;
  for (const link of links.reverse()) {
    if (!connected.has(link.parentId)) continue;
    if (connected.has(link.id)) return;
    connected.add(link.id);
    if (!link.assistant) continue;
    // The latest prompt needs one unambiguous final reply. Additional connected
    // model output after a final reply can belong to a different native branch.
    if (model !== undefined) return;
    model = link.model;
  }
  return model;
}

async function latestMainModel(
  lines: AsyncIterable<Buffer>,
  nativeId: string,
  includesStart: boolean,
) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const links: ModelLink[] = [];
  let proof: { ancestorId: string | null; model: string } | undefined;
  for await (const line of lines) {
    if (unknownHistoryHeader(line, claudeHistory)) continue;
    const text = decoder.decode(line).trim();
    if (!text) continue;
    const row: unknown = JSON.parse(text);
    if (!object(row)) return;
    if (
      !claudeHistory.include(row) ||
      row.sessionId !== nativeId ||
      row.isSidechain ||
      row.agentId != null ||
      row.parent_tool_use_id != null
    )
      continue;
    const id = uuid(row.uuid);
    if (proof) {
      if (!id) continue;
      // Only the first native record can anchor an ordinary null-root chain.
      if (proof.ancestorId === null) return;
      if (id !== proof.ancestorId) continue;
    } else if (row.type === "user" && turnStart(row, 0) !== undefined) {
      if (!id) return;
      const model = modelOnMainChain(id, links);
      if (!model) return;
      proof = { ancestorId: id, model };
    }
    const parentId = uuid(row.parentUuid);
    if (proof) {
      // The reverse walk requires each actual parent before its child, up to an explicit root.
      if (parentId) proof.ancestorId = parentId;
      else if (row.parentUuid !== null) return;
      else if (row.type === "system" && row.subtype === "compact_boundary") return proof.model;
      else if (includesStart) proof.ancestorId = null;
      else return;
      continue;
    }
    if (row.isCompactSummary) continue;
    if (!id || !parentId) continue;
    const message = row.message;
    const assistant =
      row.type === "assistant" &&
      !row.isMeta &&
      !row.isSynthetic &&
      (!object(message) || message.model !== "<synthetic>");
    const model =
      assistant &&
      object(message) &&
      message.role === "assistant" &&
      row.error == null &&
      message.stop_reason === "end_turn" &&
      typeof message.model === "string" &&
      message.model.length <= 128 &&
      message.model.trim()
        ? message.model
        : undefined;
    links.push({ id, parentId, assistant, model });
  }
  return proof?.ancestorId === null ? proof.model : undefined;
}

type ClaudeModelRead<T> = (
  log: SessionLogSnapshot,
  version: BigIntStats,
  checkBudget: () => void,
) => Promise<T | undefined>;

export async function withClaudeModelReadDeadline<T>(
  read: (checkBudget: () => void) => Promise<T>,
): Promise<T | undefined> {
  const deadline = performance.now() + CLAUDE_MODEL_LOOKBACK_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const checkBudget = () => {
    if (expired || performance.now() >= deadline)
      throw new Error("Claude model evidence read deadline");
  };
  try {
    return await Promise.race([
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          resolve(undefined);
        }, CLAUDE_MODEL_LOOKBACK_MS);
      }),
      read(checkBudget).then((proof) => (performance.now() < deadline ? proof : undefined)),
    ]);
  } finally {
    expired = true;
    clearTimeout(timer);
  }
}

/** The actual model of the last complete main-thread response in a stable native transcript. */
export function readClaudeTerminalMainModel(transcript: string, nativeId: string) {
  return withClaudeModelReadDeadline((checkBudget) =>
    readVerifiedClaudeTail(
      transcript,
      (log, version) =>
        latestMainModel(
          completeClaudeTail(log, Number(version.size), {
            maxBytes: MAX_CLAUDE_MODEL_LOOKBACK_BYTES,
            maxLineBytes: MAX_CLAUDE_MODEL_RECORD_BYTES,
            checkBudget,
          }),
          nativeId,
          version.size <= BigInt(MAX_CLAUDE_MODEL_LOOKBACK_BYTES),
        ),
      checkBudget,
    ),
  );
}

/** A final native SDK reply tied to the latest main-thread prompt and this file generation. */
export function readClaudeManagedCompletion(transcript: string, nativeId: string, turnId: string) {
  return readVerifiedClaudeTail(transcript, async (log, version) => {
    const turn = await latestTurn(completeClaudeTail(log, Number(version.size)), nativeId, {
      managed: true,
    });
    return turn?.completed && turn.promptId === turnId ? version : undefined;
  });
}

/** A stable read can rule out a model; unavailable or changed bytes return undefined. */
export function verifyClaudeManagedCompletionModel(
  transcript: string,
  nativeId: string,
  turnId: string,
  checkBudget: () => void,
  verifyIdentity?: ClaudeModelRead<boolean>,
) {
  return readVerifiedClaudeTail(
    transcript,
    async (log, version) => {
      if (verifyIdentity && !(await verifyIdentity(log, version, checkBudget))) return;
      const turn = await latestTurn(
        completeClaudeTail(log, Number(version.size), {
          maxLineBytes: MAX_CLAUDE_MODEL_RECORD_BYTES,
          checkBudget,
        }),
        nativeId,
        { managed: true, readModel: true },
      );
      return { version, model: turn?.promptId === turnId ? turn.model : undefined };
    },
    checkBudget,
  );
}

/** The actual model of the successful native SDK answer linked to this exact input. */
export async function readClaudeManagedCompletionModel(
  transcript: string,
  nativeId: string,
  turnId: string,
) {
  const proof = await withClaudeModelReadDeadline((checkBudget) =>
    verifyClaudeManagedCompletionModel(transcript, nativeId, turnId, checkBudget),
  );
  if (proof?.model) return { model: proof.model, version: proof.version };
}

/** A native final error tied to the latest managed user input. */
export function readClaudeManagedFailure(transcript: string, nativeId: string, turnId: string) {
  return readVerifiedClaudeTail(transcript, async (log, version) => {
    const turn = await latestTurn(completeClaudeTail(log, Number(version.size)), nativeId, {
      managed: true,
      acceptFailure: true,
    });
    if (turn?.promptId === turnId && turn.failure && !turn.completed)
      return { version, ...turn.failure };
  });
}

/** SDK in-turn inputs are queued_command attachments on the answer's parent chain.
 * A queued input that starts another turn is a user row, even if its receipt named the old turn. */
export function readClaudeSteeredAnswer(
  transcript: string,
  nativeId: string,
  turnId: string,
  options: { cutoffId?: string; knownCompletion: boolean },
) {
  return readVerifiedClaudeTail(transcript, async (log, version) => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let sawAnswer = false;
    let parent: string | undefined;
    const sources = new Set<string>();
    const seen = new Set<string>();
    for await (const line of completeClaudeTail(log, Number(version.size))) {
      if (unknownHistoryHeader(line, nativeHistoryRules["claude-code"]!)) continue;
      const text = decoder.decode(line).trim();
      if (!text) continue;
      const row: unknown = JSON.parse(text);
      if (!object(row)) return;
      if (row.sessionId !== nativeId || row.isSidechain || row.isCompactSummary) continue;
      const id = uuid(row.uuid);
      if (turnStart(row, 0) !== undefined) {
        if (id === turnId) {
          if (
            row.type === "user" &&
            !row.isMeta &&
            row.entrypoint === "sdk-cli" &&
            parent === id &&
            !seen.has(id) &&
            sources.size
          )
            return { sources, version };
          return;
        }
        if (options.cutoffId) return;
        sawAnswer = false;
        parent = undefined;
        sources.clear();
        seen.clear();
        continue;
      }
      if (row.isMeta) continue;
      if (row.type === "system" && row.subtype === "turn_duration" && row.error != null) {
        sawAnswer = true;
        parent = undefined;
        continue;
      }
      if (row.type !== "assistant" && row.type !== "user" && row.type !== "attachment") continue;
      if (!id || seen.has(id)) return;
      seen.add(id);
      if (!sawAnswer && row.type === "assistant") {
        sawAnswer = true;
        const message = row.message;
        if (
          (!options.cutoffId || options.cutoffId === id) &&
          row.entrypoint === "sdk-cli" &&
          row.isSynthetic !== true &&
          row.error == null &&
          object(message) &&
          message.role === "assistant" &&
          message.model !== "<synthetic>" &&
          hasText(messageText(message.content)) &&
          (message.stop_reason === "end_turn" ||
            message.stop_reason === "stop_sequence" ||
            (options.knownCompletion && message.stop_reason == null))
        )
          parent = uuid(row.parentUuid);
        continue;
      }
      if (id !== parent) continue;
      const attachment = row.attachment;
      if (
        row.type === "attachment" &&
        row.entrypoint === "sdk-cli" &&
        object(attachment) &&
        attachment.type === "queued_command" &&
        attachment.commandMode === "prompt"
      ) {
        const source = uuid(attachment.source_uuid);
        if (source) sources.add(source);
      }
      parent = uuid(row.parentUuid);
    }
  });
}
