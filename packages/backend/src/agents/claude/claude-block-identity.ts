import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { ConversationBlockIdentity } from "@agentkib/runtime-protocol";
import {
  isSessionLogVersion,
  openSessionLog,
  type SessionLogGeneration,
  type SessionLogSnapshot,
} from "../../session-log-reader";
import { frameOrigin, isClaudeToolItemId } from "./claude-frame-policy";
import type { JsonObject } from "./claude-managed-io";

const secret = randomBytes(32);
const MAX_BLOCK_SOURCES = 128;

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

export type ClaudeBlockSource = { nativeId: string; scope: string };

export function nativeClaudeBlockIdentity(
  source: ClaudeBlockSource | undefined,
  row: NativeBlockRow,
  kind: ConversationBlockIdentity["kind"],
): ConversationBlockIdentity | undefined {
  if (
    source &&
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
  namespace: string;
  request: number;
  retiredScope?: string;
  invalidated?: true;
};

export type ClaudeBlockScopeProof = {
  scope: string;
  isCurrent(): boolean;
  revalidate(): Promise<boolean>;
};

function sameGeneration(previous: SessionLogGeneration, current: SessionLogGeneration): boolean {
  // After a verified append, a cold reader can reconstruct the exact last version
  // without having its append history. The source proof still knows that version.
  return previous.anchor === current.anchor || previous.fileVersion === current.fileVersion;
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
    const previous = this.#sources.get(key);
    const sameSource = previous && sameGeneration(previous.generation, generation);
    const retiredScope = sameSource
      ? previous.invalidated
        ? previous.scope
        : previous.retiredScope
      : undefined;
    return {
      key,
      nativeId: nativeId.toLowerCase(),
      file,
      generation,
      namespace,
      request,
      retiredScope,
      scope:
        sameSource && !previous.invalidated
          ? previous.scope
          : sign("claude-main", key, generation.anchor, namespace, retiredScope ?? ""),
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
      const current = await log.currentGeneration();
      if (current && sameGeneration(source.generation, current)) {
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
    if (!source || source.invalidated) return;
    const isCurrent = () => {
      const current = this.#sources.get(key);
      return !source.invalidated && current?.scope === source.scope && !current.invalidated;
    };
    const readVersion = async () => {
      try {
        const log = await openSessionLog(source.file);
        try {
          const current = this.#sources.get(key);
          if (current && isCurrent() && (await this.verify(current, log)) && isCurrent())
            return log.opened;
        } finally {
          await log.close();
        }
      } catch {
        this.withdraw(source);
      }
    };
    let version = await readVersion();
    if (!version) return;
    return {
      scope: source.scope,
      isCurrent,
      revalidate: async () => {
        if (!isCurrent()) return false;
        try {
          if (!version || !(await isSessionLogVersion(source.file, version)))
            version = await readVersion();
        } catch {
          this.withdraw(source);
          return false;
        }
        return !!version && isCurrent();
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
