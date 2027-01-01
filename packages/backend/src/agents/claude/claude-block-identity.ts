import { createHmac, randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type { ConversationBlockIdentity } from "@agentkib/runtime-protocol";
import {
  observeOpenSessionLogGeneration,
  openSessionLog,
  sameSessionLogVersion,
  SESSION_LOG_APPEND_PROBE_BUDGET,
  type SessionLogGeneration,
  type SessionLogSnapshot,
} from "../../session-log-reader";
import {
  ClaudeLogContinuity,
  completeClaudeOpening,
  staleClaudeLog,
  type ClaudeLogProof,
  type ClaudeLogRead,
  type ClaudeOpeningRecord,
} from "./claude-log-continuity";
import { CLAUDE_SOURCE_HEAD_BYTES } from "../../sessions/claude-source-observation";
import { frameOrigin, isClaudeToolItemId } from "./claude-frame-policy";
import type { JsonObject } from "./claude-managed-io";

export type { ClaudeLogProof, ClaudeLogRead } from "./claude-log-continuity";

const secret = randomBytes(32);
const MAX_SCOPE_VERIFICATION_ATTEMPTS = 3;
// One opening witness in preparePageSource(), then at most one per verification attempt.
const CLAUDE_SCOPE_READ_BUDGET = (1 + MAX_SCOPE_VERIFICATION_ATTEMPTS) * CLAUDE_SOURCE_HEAD_BYTES;
const CLAUDE_APPEND_PROBE_BUDGET =
  (1 + MAX_SCOPE_VERIFICATION_ATTEMPTS) * SESSION_LOG_APPEND_PROBE_BUDGET;
export const CLAUDE_TRANSCRIPT_READ_BUDGET = CLAUDE_SCOPE_READ_BUDGET + CLAUDE_APPEND_PROBE_BUDGET;
// Rebinding reserves another opening witness and one pair of append probes.
export const CLAUDE_SOURCE_REOPEN_READ_BUDGET =
  CLAUDE_SOURCE_HEAD_BYTES + SESSION_LOG_APPEND_PROBE_BUDGET;

function sign(...parts: string[]): string {
  return createHmac("sha256", secret)
    .update(JSON.stringify(parts))
    .digest()
    .subarray(0, 16)
    .toString("base64url");
}

export function claudeApiMessageId(value: unknown): value is string {
  return typeof value === "string" && /^msg_[A-Za-z0-9_-]{1,250}$/.test(value);
}

export function claudeApiBlockIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function claudeBlockIdentity(
  scope: string | undefined,
  message: unknown,
  index: unknown,
  kind: ConversationBlockIdentity["kind"],
): ConversationBlockIdentity | undefined {
  if (!scope || !claudeApiMessageId(message) || !claudeApiBlockIndex(index)) return;
  return { scope, message: sign("claude-api-message", scope, message), index, kind };
}

type NativeBlockRow = {
  type?: unknown;
  entrypoint?: unknown;
  sessionId?: unknown;
  isSidechain?: unknown;
  isMeta?: unknown;
  isSynthetic?: unknown;
  isCompactSummary?: unknown;
  parent_tool_use_id?: unknown;
  parentToolUseId?: unknown;
  apiBlockIndex?: unknown;
  message?: { id?: unknown; role?: unknown; model?: unknown; content?: unknown };
};

export type ClaudeBlockSource = { nativeId: string; scope: string; recordUnverified?: true };

export function nativeClaudeBlockIdentity(
  source: ClaudeBlockSource | undefined,
  row: NativeBlockRow,
  kind: ConversationBlockIdentity["kind"],
): ConversationBlockIdentity | undefined {
  if (
    source &&
    !source.recordUnverified &&
    row.type === "assistant" &&
    row.entrypoint === "sdk-cli" &&
    typeof row.sessionId === "string" &&
    row.sessionId.toLowerCase() === source.nativeId &&
    !row.isSidechain &&
    !row.isMeta &&
    !row.isSynthetic &&
    !row.isCompactSummary &&
    row.parent_tool_use_id == null &&
    row.parentToolUseId == null &&
    row.message?.role === "assistant" &&
    row.message.model !== "<synthetic>" &&
    Array.isArray(row.message.content) &&
    row.message.content.length === 1 &&
    row.message.content[0]?.type === (kind === "text" ? "text" : "tool_use") &&
    (kind !== "tool-use" || isClaudeToolItemId(row.message.content[0]?.id))
  )
    return claudeBlockIdentity(source.scope, row.message.id, row.apiBlockIndex, kind);
}

type PreparedSource = { source: ClaudeBlockSource; witness: ClaudeLogProof };

export type ClaudeBlockScopeProof = {
  scope: string;
  isCurrent(): boolean;
  revalidate(): Promise<boolean>;
};

async function nativeSource(
  read: ClaudeLogRead,
  log: SessionLogSnapshot,
  stat: BigIntStats,
  preparingPage = false,
): Promise<ClaudeOpeningRecord | undefined> {
  const size = Math.min(Number(stat.size), CLAUDE_SOURCE_HEAD_BYTES);
  const buffer = Buffer.allocUnsafe(size);
  let filled = 0;
  let opening: ClaudeOpeningRecord | undefined;
  while (filled < size) {
    const { bytesRead } = await log.readCurrent(buffer, filled, size - filled, filled, (count) => {
      const end = filled + count;
      opening ??= completeClaudeOpening(buffer.subarray(0, end));
      if (!opening) return;
      if (end < size) read.observePartialOpening(opening);
      else read.observeOpening(opening, preparingPage);
    });
    if (!bytesRead) return;
    filled += bytesRead;
  }
  return opening ?? { fingerprint: "record-unavailable", recordUnverified: true };
}

/** Only normal history reads establish a lineage. The runner reopens an already known one. */
export class ClaudeBlockSources {
  #continuity = new ClaudeLogContinuity();

  clear(): void {
    this.#continuity.clear();
  }

  begin(key: string, file: string, firstPage: boolean): ClaudeLogRead {
    return this.#continuity.start(key, file, firstPage);
  }

  observeBound(matches: (key: string, nativeRef: string) => boolean) {
    return this.#continuity.observeBound(matches);
  }

  async preparePageSource(
    read: ClaudeLogRead,
    nativeId: string,
    log: SessionLogSnapshot,
  ): Promise<PreparedSource> {
    const generation = await log.generation();
    const opening = read.proved(generation)
      ? read.opening
      : await nativeSource(read, log, generation.stat, true);
    if (!opening) {
      await log.pathStat();
      throw staleClaudeLog();
    }
    read.observeOpening(opening, true);
    read.bindNativeRef(nativeId);
    return {
      source: {
        nativeId: nativeId.toLowerCase(),
        scope: read.scope,
        recordUnverified: opening.recordUnverified,
      },
      witness: read.candidate(generation, log.opened),
    };
  }

  async verify(
    read: ClaudeLogRead,
    log: SessionLogSnapshot,
    prepared?: ClaudeLogProof,
  ): Promise<ClaudeLogProof | undefined> {
    try {
      for (let attempt = 0; attempt < MAX_SCOPE_VERIFICATION_ATTEMPTS; attempt++) {
        const version = await log.observeGeneration();
        if (!version) break;
        const { generation, observed } = version;
        if (observed.size > generation.stat.size) continue;
        if (!sameSessionLogVersion(generation.stat, observed)) break;
        if (
          read.proved(generation) ||
          (prepared?.generation === generation && read.usable(prepared))
        )
          return read.candidate(generation, observed);

        const opening = await nativeSource(read, log, generation.stat);
        if (opening) read.observeOpening(opening);
        const current = await log.pathStat();
        if (!opening) break;
        if (current.size > generation.stat.size) continue;
        if (!sameSessionLogVersion(generation.stat, current)) break;
        return read.candidate(generation, current);
      }
    } catch {
      // The observer already recorded any conclusive interruption at the point of sampling.
    }
  }

  async prove(key: string): Promise<ClaudeBlockScopeProof | undefined> {
    const source = this.#continuity.live(key);
    if (!source) return;
    const check = async (generation?: SessionLogGeneration) => {
      const read = source.reopen();
      try {
        let proof: ClaudeLogProof | undefined;
        if (generation) {
          const current = await observeOpenSessionLogGeneration(read.file, generation, read);
          if (current && read.proved(generation)) proof = read.candidate(generation, current);
        }
        if (!proof) {
          const log = await openSessionLog(read.file, read);
          try {
            proof = await this.verify(read, log);
          } finally {
            await log.close();
          }
        }
        if (proof && read.publish(proof)) return { read, proof };
      } catch {
        // This attempt had no usable proof. Other readers keep their own evidence.
      } finally {
        read.release();
      }
    };
    let last = await check();
    if (!last) return;
    let refused = false;
    return {
      scope: source.lineage.scope,
      isCurrent: () => {
        if (!last?.read.usable(last.proof)) refused = true;
        return !refused;
      },
      revalidate: async () => {
        if (refused || !last?.read.current()) return false;
        const next = await check(last.proof.generation);
        if (!next || !next.read.usable(next.proof)) refused = true;
        else last = next;
        return !refused;
      },
    };
  }
}

type StreamResponse = {
  id: string;
  turn: string;
  proof?: ClaudeBlockScopeProof;
  blocks: Map<number, string>;
  preview?: { itemId: string; identity: ConversationBlockIdentity };
};

type StreamTextItem = { id: string; text: string; turnId: string };

/** Only positions named by the API, never the local order of singleton confirmations. */
export class ClaudeStreamBlocks {
  #response?: StreamResponse;

  reset(): void {
    this.#response = undefined;
  }

  observe(
    frame: JsonObject,
    turn: string,
    proveScope?: () => Promise<ClaudeBlockScopeProof | undefined>,
  ): Promise<void> | undefined {
    if (frameOrigin(frame).kind !== "main") return;
    if (this.#response?.turn !== turn || frame.type === "result") this.#response = undefined;
    const proof = this.#response?.proof;
    if (
      frame.type === "assistant" &&
      proof &&
      (frame.message?.id === this.#response?.id || this.#response?.preview)
    )
      return proof.revalidate().then(() => undefined);
    if (frame.type !== "stream_event") return;
    const { event } = frame;
    if (event?.type === "message_start") {
      this.#response = undefined;
      const id = event.message?.id;
      if (
        !proveScope ||
        !claudeApiMessageId(id) ||
        event.message.role !== "assistant" ||
        event.message.model === "<synthetic>"
      )
        return;
      const response: StreamResponse = { id, turn, blocks: new Map() };
      this.#response = response;
      return Promise.resolve()
        .then(proveScope)
        .then((proof) => {
          response.proof = proof;
        })
        .catch(() => undefined);
    }
    if (event?.type === "content_block_delta" && event.delta?.type === "text_delta" && proof)
      return proof.revalidate().then(() => undefined);
    if (event?.type !== "content_block_start" || !claudeApiBlockIndex(event.index)) return;
    const response = this.#response;
    if (!response?.proof?.isCurrent()) return;
    const block = event.content_block;
    const kind =
      block?.type === "text"
        ? "text"
        : block?.type === "tool_use" && isClaudeToolItemId(block.id)
          ? block.id
          : "other";
    if (
      response.blocks.size >= 1024 ||
      (response.blocks.has(event.index) && response.blocks.get(event.index) !== kind)
    ) {
      this.#response = undefined;
      return;
    }
    response.blocks.set(event.index, kind);
  }

  textDelta(frame: JsonObject, turn: string): ConversationBlockIdentity | null {
    const response = this.#response;
    const index = frame.event?.index;
    return frame.type === "stream_event" &&
      frame.event?.type === "content_block_delta" &&
      frame.event?.delta?.type === "text_delta" &&
      claudeApiBlockIndex(index) &&
      response?.turn === turn &&
      response.proof?.isCurrent() &&
      response.blocks.get(index) === "text" &&
      frameOrigin(frame).kind === "main"
      ? (claudeBlockIdentity(response.proof.scope, response.id, index, "text") ?? null)
      : null;
  }

  textDeltaPayload(frame: JsonObject, item: StreamTextItem, offset: number, withIdentity: boolean) {
    const ephemeral = item.id.startsWith("live:");
    const identity = withIdentity && ephemeral ? this.textDelta(frame, item.turnId) : undefined;
    if (identity !== undefined && this.#response)
      this.#response.preview = identity ? { itemId: item.id, identity } : undefined;
    return {
      itemId: item.id,
      turnId: item.turnId,
      text: item.text.slice(offset),
      offset,
      ephemeral,
      ...(identity !== undefined && { block_identity: identity }),
    };
  }

  textUpsertPayload(item: StreamTextItem, withIdentity: boolean) {
    const ephemeral = item.id.startsWith("live:");
    const response = this.#response;
    const preview = response?.preview;
    // A sibling confirmation can re-send the current preview without confirming its block.
    const identity =
      preview?.itemId === item.id && response?.turn === item.turnId && response.proof?.isCurrent()
        ? preview.identity
        : null;
    return {
      id: item.id,
      kind: "agent-message",
      turn_id: item.turnId,
      content: item.text,
      attachment_count: 0,
      truncated: false,
      ephemeral,
      ...(withIdentity && ephemeral && { block_identity: identity }),
    };
  }

  confirm(
    frame: JsonObject,
    turn: string,
    localIndex: number,
    kind: ConversationBlockIdentity["kind"],
  ): ConversationBlockIdentity | undefined {
    const response = this.#response;
    if (
      frame.type !== "assistant" ||
      response?.turn !== turn ||
      !response.proof?.isCurrent() ||
      frame.message?.id !== response.id ||
      frame.message?.role !== "assistant" ||
      frame.message?.model === "<synthetic>" ||
      frameOrigin(frame).kind !== "main" ||
      frame.isReplay === true ||
      frame.isSynthetic === true
    )
      return;
    const content = frame.message.content;
    if (!Array.isArray(content)) return;
    const block = content[localIndex];
    const evidence =
      kind === "text" && block?.type === "text"
        ? "text"
        : kind === "tool-use" && block?.type === "tool_use"
          ? block.id
          : undefined;
    if (typeof evidence !== "string") return;
    if (content.length === 1 && claudeApiBlockIndex(frame.apiBlockIndex)) {
      if (response.blocks.get(frame.apiBlockIndex) === evidence)
        return claudeBlockIdentity(response.proof.scope, response.id, frame.apiBlockIndex, kind);
      return;
    }
    // Tool IDs are native structured evidence, even when stdout omits its block index.
    if (kind !== "tool-use" || !isClaudeToolItemId(evidence)) return;
    const indices = [...response.blocks].filter(([, value]) => value === evidence);
    if (indices.length === 1)
      return claudeBlockIdentity(response.proof.scope, response.id, indices[0]![0], kind);
  }
}
