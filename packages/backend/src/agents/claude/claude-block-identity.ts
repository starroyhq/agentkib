import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type { ConversationBlockIdentity } from "@agentkib/runtime-protocol";
import {
  isOpenSessionLogGeneration,
  isSessionLogVersion,
  openSessionLog,
  sessionLogIdentity,
  type SessionLogGeneration,
  type SessionLogSnapshot,
} from "../../session-log-reader";
import { frameOrigin, isClaudeToolItemId } from "./claude-frame-policy";
import type { JsonObject } from "./claude-managed-io";

const secret = randomBytes(32);
const MAX_BLOCK_SOURCES = 128;
const CLAUDE_SOURCE_HEAD_BYTES = 16 * 1024;
const MAX_SCOPE_VERIFICATION_ATTEMPTS = 3;
// One opening witness in prepare(), then at most one per verification attempt.
export const CLAUDE_SCOPE_READ_BUDGET =
  (1 + MAX_SCOPE_VERIFICATION_ATTEMPTS) * CLAUDE_SOURCE_HEAD_BYTES;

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

type ObservedSource = ClaudeBlockSource & {
  key: string;
  file: string;
  generation: SessionLogGeneration;
  nativeScope: string;
  namespace: string;
  request: number;
  invalidated?: true;
};

export type ClaudeBlockScopeProof = {
  scope: string;
  isCurrent(): boolean;
  revalidate(): Promise<boolean>;
};

async function nativeSource(
  log: SessionLogSnapshot,
  stat: BigIntStats,
  key: string,
  namespace: string,
) {
  const size = Math.min(Number(stat.size), CLAUDE_SOURCE_HEAD_BYTES);
  const buffer = Buffer.allocUnsafe(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await log.readCurrent(buffer, filled, size - filled, filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  const bytes = buffer.subarray(0, filled);
  let start = 0;
  let first: Buffer | undefined;
  for (let end = bytes.indexOf(10, start); end >= 0; end = bytes.indexOf(10, start)) {
    const row = bytes.subarray(start, end);
    if (row.some((byte) => byte !== 32 && byte !== 9 && byte !== 13)) {
      first = row;
      break;
    }
    start = end + 1;
  }
  // The physical identity and first complete record are immutable across normal appends.
  // An incomplete or oversized opening record can still identify a physical replacement.
  const head = first ? createHash("sha256").update(first).digest("hex") : "record-unavailable";
  return {
    nativeScope: sign(
      "claude-main",
      key,
      namespace,
      sessionLogIdentity(stat),
      String(stat.birthtimeNs),
      head,
    ),
    ...(first ? {} : { recordUnverified: true as const }),
  };
}

/** Scope proofs come from a normal history read. The runner only reopens a known file. */
export class ClaudeBlockSources {
  #namespace = randomUUID();
  #nextRequest = 0;
  #sources = new Map<string, ObservedSource>();

  clear(): void {
    this.#namespace = randomUUID();
    this.#sources.clear();
  }

  async prepare(
    key: string,
    nativeId: string,
    file: string,
    log: SessionLogSnapshot,
  ): Promise<ObservedSource> {
    const namespace = this.#namespace;
    const request = ++this.#nextRequest;
    const generation = await log.generation();
    const cached = this.#sources.get(key);
    const { nativeScope, recordUnverified } =
      cached?.generation === generation
        ? cached
        : await nativeSource(log, generation.stat, key, namespace);
    const previous = this.#sources.get(key);
    let scope = nativeScope;
    if (previous?.nativeScope === nativeScope) {
      const shortened = generation.stat.size < previous.generation.stat.size;
      // A witnessed in-place truncation or failed proof retires the existing display scope.
      scope =
        shortened || previous.invalidated
          ? sign("claude-discontinuity", nativeScope, generation.fileVersion, previous.scope)
          : previous.scope;
    }
    return {
      key,
      nativeId: nativeId.toLowerCase(),
      file,
      generation,
      namespace,
      request,
      nativeScope,
      recordUnverified,
      scope,
    };
  }

  remember(source: ObservedSource): boolean {
    const previous = this.#sources.get(source.key);
    if (
      source.invalidated ||
      source.namespace !== this.#namespace ||
      (previous?.invalidated && previous.scope === source.scope)
    )
      return false;
    if (previous && previous.request > source.request) return previous.scope === source.scope;
    this.#sources.delete(source.key);
    this.#sources.set(source.key, source);
    if (this.#sources.size > MAX_BLOCK_SOURCES)
      this.#sources.delete(this.#sources.keys().next().value!);
    return true;
  }

  onOpenFailure(key: string, file: string): () => void {
    const source = this.#sources.get(key);
    return () => {
      if (source?.file === file) this.withdraw(source);
    };
  }

  async verify(source: ObservedSource, log: SessionLogSnapshot): Promise<boolean> {
    try {
      let previous: BigIntStats | undefined;
      for (let attempt = 0; attempt < MAX_SCOPE_VERIFICATION_ATTEMPTS; attempt++) {
        const current = await log.currentGeneration();
        if (!current || current.stat.size < source.generation.stat.size) break;
        if (
          previous &&
          (current.stat.size <= previous.size ||
            current.stat.birthtimeNs !== previous.birthtimeNs ||
            sessionLogIdentity(current.stat) !== sessionLogIdentity(previous))
        )
          break;

        if (previous || current !== source.generation) {
          const { nativeScope } = await nativeSource(
            log,
            current.stat,
            source.key,
            source.namespace,
          );
          if (nativeScope !== source.nativeScope) break;
          // A writer may have appended while we read the opening record. Only growth
          // of the same source gets another witness, on this same descriptor.
          if (!(await isSessionLogVersion(source.file, current.stat))) {
            previous = current.stat;
            continue;
          }
        }

        source.generation = current;
        return true;
      }
    } catch {
      // Missing or changing history withdraws the last proof of this source.
    }
    this.withdraw(source);
    return false;
  }

  withdraw(source: ObservedSource): void {
    source.invalidated = true;
    const current = this.#sources.get(source.key);
    if (current?.scope === source.scope) current.invalidated = true;
  }

  async prove(key: string): Promise<ClaudeBlockScopeProof | undefined> {
    const source = this.#sources.get(key);
    if (!source || source.invalidated || source.recordUnverified) return;
    const isCurrent = () => {
      const current = this.#sources.get(key);
      return !source.invalidated && current?.scope === source.scope && !current.invalidated;
    };
    const readGeneration = async () => {
      try {
        const log = await openSessionLog(source.file);
        try {
          const current = this.#sources.get(key);
          if (current && isCurrent() && (await this.verify(current, log)) && isCurrent())
            return current.generation;
        } finally {
          await log.close();
        }
      } catch {
        this.withdraw(source);
      }
    };
    let generation = await readGeneration();
    if (!generation) return;
    return {
      scope: source.scope,
      isCurrent,
      revalidate: async () => {
        if (!isCurrent()) return false;
        try {
          if (!generation || !(await isOpenSessionLogGeneration(source.file, generation)))
            generation = await readGeneration();
        } catch {
          this.withdraw(source);
          return false;
        }
        return !!generation && isCurrent();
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
