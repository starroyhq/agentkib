import {
  conversationBlockIdentity,
  conversationBlockKey,
  conversationBlockSourceScope,
  nativeIdOfClaudeFollowerTool,
  type ConversationBlockIdentity,
  type ConversationCompactionTrigger,
  type ConversationEventKind,
  type ConversationSentAttachment,
  type ConversationTurnMeta,
} from "@agentkib/runtime-protocol";
import {
  assertUniqueConversationBlocks,
  foreignConversationBlock,
  foreignConversationSnapshot,
  mergeConversationItems,
  reconcileConversationSnapshot,
  removeForeignConversationStreamRows,
  rememberSettledBlocks,
  visibleConversationBlock,
  type NativeBlockScopes,
} from "./block-overlays";
import type { ConversationAddresses } from "./conversation-addresses";

export { nativeIdOfClaudeFollowerTool };
export { conversationBlockSourceScope };
export { duplicateConversationBlocks } from "@agentkib/runtime-protocol";
export { mergeConversationItems, rememberNativeBlockScopes } from "./block-overlays";
export {
  fileReferenceLines,
  fileReferencePath,
  looksLikeFilePath,
  type FileReferenceLines,
} from "./file-references";

/** Transport-independent conversation state shared by desktop and Remote. */
export interface ConversationItem {
  id: string;
  kind: ConversationEventKind;
  turn_id?: string | null;
  turn_meta?: ConversationTurnMeta;
  message_phase?: "commentary" | "final_answer" | null;
  /** Completed Claude update that its native UI displays as a mid-turn summary. */
  claude_update_summary?: true;
  timestamp?: string;
  /** Present on compaction boundaries. Unknown means the native record did not report a trigger. */
  compaction_trigger?: ConversationCompactionTrigger;
  content?: string;
  tool_name?: string;
  tool_status?: string;
  duration_ms?: number | null;
  attachment_count: number;
  images?: { id: string; mimeType?: string; name?: string }[];
  attachments?: ConversationSentAttachment[];
  truncated: boolean;
  /** Live-only identity that an authoritative native history response may replace. */
  ephemeral?: boolean;
  block_identity?: ConversationBlockIdentity | null;
  /** Text the CLI wrote itself (a local command's output, an API or failed-turn error). */
  cli_output?: boolean;
}

interface StreamEnvelope {
  protocolVersion: 2;
  subscriptionId: string;
  sessionId: string;
  runtimeBootId: string;
  epoch: string | number;
  seq: number;
  cursor: string;
}

export type SessionStreamEvent<Live extends object = Record<string, unknown>> = StreamEnvelope &
  (
    | {
        type: "snapshot";
        payload: {
          live: Live;
          items?: ConversationItem[];
          replaceItems?: boolean;
          /** Only covered or explicitly removed turns replace already displayed history. */
          preserveItemsOutsideCoverage?: boolean;
          removedItemIds?: string[];
          /** Changes only when bounded deletion records require a full history reread. */
          historyCacheEpoch?: string;
          blockSourceScope?: string;
          removedTurnIds?: string[];
          authoritativeTurnIds?: string[];
        };
      }
    | { type: "state"; payload: Partial<Live> }
    | {
        type: "text-delta";
        /** offset is UTF-16 code units, matching JavaScript string.length. */
        payload: {
          text: string;
          offset: number;
          turnId?: string;
          itemId?: string;
          ephemeral?: boolean;
          block_identity?: ConversationBlockIdentity | null;
        };
      }
    | { type: "item-upsert"; payload: ConversationItem }
    | { type: "invalidate"; payload: { domains: string[] } }
    | { type: "resync-required"; payload: { reason: string } }
  );

export interface ConversationState<Live extends object = Record<string, unknown>> {
  sessionId: string;
  subscriptionId?: string;
  runtimeBootId?: string;
  epoch?: string | number;
  /** Delivery ordering only. Never use this as the control/CAS revision. */
  seq: number;
  cursor?: string;
  live?: Live;
  items: ConversationItem[];
  streamText: string;
  resyncRequired?: string;
  invalidatedDomains: string[];
  retiredEpochs: string[];
  /** Native identities remain settled even if a bounded snapshot omits their rows. */
  settledBlocks?: ReadonlySet<string>;
  blockHistoryEpoch?: string;
  /** Last accepted snapshot or latest HTTP source, scoped to the current runtime. */
  blockSourceScope?: string;
  /** Unstamped streamed rows inherit the last source witnessed on this stream. */
  streamBlockSourceScope?: string;
}

export interface ConversationSubscription<Live extends object = Record<string, unknown>> {
  subscriptionId: string;
  events: SessionStreamEvent<Live>[];
  cursor?: string;
}

export interface ConversationTransport<Live extends object = Record<string, unknown>> {
  request<Result>(path: string, body?: unknown, signal?: AbortSignal): Promise<Result>;
  subscribe(sessionId: string, cursor?: string): Promise<ConversationSubscription<Live>>;
  unsubscribe(subscriptionId: string): Promise<void>;
  onEvent(listener: (event: SessionStreamEvent<Live>) => void): () => void;
}

export function createConversationState<Live extends object = Record<string, unknown>>(
  sessionId: string,
): ConversationState<Live> {
  return {
    sessionId,
    seq: -1,
    items: [],
    streamText: "",
    invalidatedDomains: [],
    retiredEpochs: [],
  };
}

const streamWireIds = new WeakMap<ConversationItem, string>();

export function sessionStreamItemWireId(item: ConversationItem): string {
  return streamWireIds.get(item) ?? item.id;
}

function withdrawUnprovedBlock(items: ConversationItem[], id: string): ConversationItem[] {
  const visible = items.filter(
    (item) => item.ephemeral !== true || sessionStreamItemWireId(item) !== id,
  );
  return visible.length === items.length ? items : visible;
}

function mergeStreamItems(
  previous: ConversationItem[],
  incoming: ConversationItem[],
): ConversationItem[] {
  let persistedTools: Set<string> | undefined;
  const items = incoming.flatMap((item) => {
    if (!visibleConversationBlock(item)) return [];
    // The wire keeps preview IDs separate so already loaded Web clients can
    // remove them independently. Use native identity only for the local view.
    const nativeId =
      item.ephemeral && item.kind === "tool-summary"
        ? nativeIdOfClaudeFollowerTool(item.id)
        : undefined;
    if (!nativeId) return [item];
    persistedTools ??= new Set(
      [...previous, ...incoming]
        .filter((item) => item.kind === "tool-summary" && item.ephemeral !== true)
        .map((item) => item.id),
    );
    if (persistedTools.has(nativeId)) return [];
    const preview = { ...item, id: nativeId };
    streamWireIds.set(preview, item.id);
    return [preview];
  });
  return items.length ? mergeConversationItems(previous, items) : previous;
}

function streamTextOf(live: object): string {
  return "streamText" in live && typeof live.streamText === "string" ? live.streamText : "";
}

function resync<Live extends object>(state: ConversationState<Live>, reason: string) {
  return state.resyncRequired === reason ? state : { ...state, resyncRequired: reason };
}

/** A cursor advances only after the corresponding event has actually been applied. */
export function reduceSessionStreamEvent<Live extends object>(
  state: ConversationState<Live>,
  event: SessionStreamEvent<Live>,
  nativeBlockScopes?: NativeBlockScopes,
  blockSourceScope?: string,
  addresses?: ConversationAddresses,
): ConversationState<Live> {
  if (event.sessionId !== state.sessionId) return state;
  if (event.protocolVersion !== 2) return resync(state, "incompatible-protocol");
  if (!Number.isSafeInteger(event.seq) || event.seq < 0) return resync(state, "invalid-sequence");
  const sameEpoch = state.epoch === event.epoch && state.runtimeBootId === event.runtimeBootId;
  const eventEpoch = JSON.stringify([event.runtimeBootId, event.epoch]);
  if (state.retiredEpochs.includes(eventEpoch)) return state;
  // A new subscription epoch cannot reopen a retired runtime's transcript.
  if (state.runtimeBootId !== event.runtimeBootId) {
    const runtimePrefix = `[${JSON.stringify(event.runtimeBootId)},`;
    if (state.retiredEpochs.some((epoch) => epoch.startsWith(runtimePrefix))) return state;
  }
  if (event.type === "snapshot") {
    // A new subscription may replay its baseline; it must never overwrite newer items.
    if (sameEpoch && event.seq < state.seq) return state;
    const sameRuntime =
      state.runtimeBootId === undefined || state.runtimeBootId === event.runtimeBootId;
    const existingSource = sameRuntime ? (blockSourceScope ?? state.blockSourceScope) : undefined;
    const snapshotSource =
      conversationBlockSourceScope(event.payload.blockSourceScope) ??
      (sameRuntime ? state.streamBlockSourceScope : undefined);
    const foreignSource =
      sameRuntime &&
      foreignConversationSnapshot(event.payload.items ?? [], existingSource, snapshotSource);
    const blockHistoryEpoch = foreignSource
      ? state.blockHistoryEpoch
      : (event.payload.historyCacheEpoch ?? (sameEpoch ? state.blockHistoryEpoch : undefined));
    const keepSettled = sameEpoch && blockHistoryEpoch === state.blockHistoryEpoch;
    const settled = keepSettled ? state.settledBlocks : undefined;
    const sameBlockSource = sameRuntime && blockHistoryEpoch === state.blockHistoryEpoch;
    if (!foreignSource && addresses) {
      if (!sameRuntime) addresses.reset();
      addresses.acceptSource(existingSource ?? snapshotSource);
    }
    const observed = removeForeignConversationStreamRows(
      event.payload.items ?? [],
      sameBlockSource ? nativeBlockScopes : undefined,
      sameBlockSource ? existingSource : undefined,
    );
    const items = foreignSource
      ? state.items
      : mergeStreamItems(
          [],
          reconcileConversationSnapshot(
            state.items,
            addresses?.rows(observed) ?? observed,
            settled,
            addresses?.removed(event.payload.removedItemIds) ?? event.payload.removedItemIds,
            event.payload.removedTurnIds,
          ),
        );
    const settledBlocks = rememberSettledBlocks(settled, items);
    return {
      sessionId: state.sessionId,
      subscriptionId: event.subscriptionId,
      runtimeBootId: event.runtimeBootId,
      epoch: event.epoch,
      seq: event.seq,
      cursor: event.cursor,
      live: foreignSource ? { ...event.payload.live, streamText: "" } : event.payload.live,
      items,
      streamText: foreignSource ? "" : streamTextOf(event.payload.live),
      invalidatedDomains: [],
      retiredEpochs:
        !sameEpoch && state.epoch !== undefined
          ? [...state.retiredEpochs, JSON.stringify([state.runtimeBootId, state.epoch])].slice(-16)
          : state.retiredEpochs,
      ...(blockHistoryEpoch !== undefined && { blockHistoryEpoch }),
      ...(existingSource || snapshotSource
        ? { blockSourceScope: existingSource ?? snapshotSource }
        : {}),
      ...(snapshotSource && { streamBlockSourceScope: snapshotSource }),
      ...(settledBlocks && { settledBlocks }),
    };
  }
  if (!sameEpoch) return resync(state, "epoch-changed");
  if (event.seq <= state.seq) return state;
  if (event.type === "resync-required") return resync(state, event.payload.reason);
  if (state.resyncRequired) return state;
  if (event.seq !== state.seq + 1) return resync(state, "sequence-gap");
  const next = {
    ...state,
    subscriptionId: event.subscriptionId,
    seq: event.seq,
    cursor: event.cursor,
  };
  const currentSource = blockSourceScope ?? state.blockSourceScope;
  const foreignStream =
    !!currentSource &&
    !!state.streamBlockSourceScope &&
    currentSource !== state.streamBlockSourceScope;
  switch (event.type) {
    case "state":
      if (!state.live) return resync(state, "snapshot-required");
      return {
        ...next,
        live: {
          ...state.live,
          ...event.payload,
          ...(foreignStream && { streamText: state.streamText }),
        },
        streamText:
          !foreignStream && "streamText" in event.payload
            ? streamTextOf(event.payload)
            : state.streamText,
      };
    case "item-upsert": {
      let item = event.payload;
      if (foreignStream && conversationBlockIdentity(item.block_identity)?.scope !== currentSource)
        return next;
      if (item.ephemeral === true && item.block_identity === null)
        return {
          ...next,
          items: withdrawUnprovedBlock(state.items, addresses?.address(item.id) ?? item.id),
        };
      if (
        foreignConversationBlock(
          nativeBlockScopes,
          item.turn_id,
          item.block_identity,
          currentSource,
        )
      )
        return next;
      const key = conversationBlockKey(item);
      if (item.ephemeral === true && key !== undefined && state.settledBlocks?.has(key))
        return next;
      item = addresses?.row(item) ?? item;
      const settledBlocks = rememberSettledBlocks(state.settledBlocks, [item]);
      return {
        ...next,
        items: mergeStreamItems(state.items, [item]),
        ...(settledBlocks && { settledBlocks }),
      };
    }
    case "invalidate":
      return {
        ...next,
        invalidatedDomains: [...new Set([...state.invalidatedDomains, ...event.payload.domains])],
      };
    case "text-delta": {
      const { text, offset, turnId, ephemeral, block_identity } = event.payload;
      let { itemId } = event.payload;
      const identity = conversationBlockIdentity(block_identity);
      if (foreignStream && identity?.scope !== currentSource) return next;
      if (block_identity === null && itemId)
        return {
          ...next,
          items: withdrawUnprovedBlock(state.items, addresses?.address(itemId) ?? itemId),
        };
      if (foreignConversationBlock(nativeBlockScopes, turnId, identity, currentSource)) return next;
      if (block_identity !== undefined && (identity?.kind !== "text" || !itemId)) return next;
      const key = identity
        ? conversationBlockKey({ kind: "agent-message", block_identity: identity })
        : undefined;
      if (key !== undefined && state.settledBlocks?.has(key)) return next;
      itemId = addresses?.delta(event.payload).itemId ?? itemId;
      const identified =
        key === undefined
          ? undefined
          : state.items.find((item) => conversationBlockKey(item) === key);
      const existing =
        identified ??
        (itemId
          ? state.items.find(
              (item) =>
                item.id === itemId && (key === undefined || item.block_identity === undefined),
            )
          : undefined);
      if (key !== undefined && existing && existing.ephemeral !== true && existing.block_identity)
        return next;
      const previous = itemId ? (existing?.content ?? "") : state.streamText;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > previous.length)
        return resync(state, "text-offset-gap");
      // Replayed overlapping bytes are allowed only when they agree with applied content.
      const overlap = Math.min(text.length, previous.length - offset);
      if (previous.slice(offset, offset + overlap) !== text.slice(0, overlap))
        return resync(state, "text-offset-conflict");
      const content = previous + text.slice(overlap);
      if (!itemId) return { ...next, streamText: content };
      const item: ConversationItem = {
        kind: "agent-message",
        attachment_count: 0,
        truncated: false,
        ...existing,
        id: itemId,
        ...(turnId ? { turn_id: turnId } : {}),
        ...(identity
          ? { block_identity: identity, ephemeral: true }
          : ephemeral !== undefined
            ? { ephemeral }
            : {}),
        content,
      };
      return { ...next, items: mergeConversationItems(state.items, [item]) };
    }
  }
}

export const reduceConversationEvent = reduceSessionStreamEvent;

export function createConversationStore<Live extends object = Record<string, unknown>>(
  sessionId: string,
  checkpoint?: ConversationState<Live>,
) {
  let state =
    checkpoint?.sessionId === sessionId ? checkpoint : createConversationState<Live>(sessionId);
  const listeners = new Set<() => void>();
  const publish = (next: ConversationState<Live>) => {
    if (next === state) return;
    if (next.items !== state.items) assertUniqueConversationBlocks(next.items, "stream");
    state = next;
    for (const listener of listeners) listener();
  };
  const reconcileNativeBlockScopes = (
    scopes: NativeBlockScopes | undefined,
    blockSourceScope?: string,
    replaceUnsourced = false,
  ) => {
    const previous = state.blockSourceScope;
    const replaced =
      !!blockSourceScope && blockSourceScope !== previous && (!!previous || replaceUnsourced);
    const items = replaced
      ? []
      : removeForeignConversationStreamRows(state.items, scopes, blockSourceScope);
    if (items !== state.items || (blockSourceScope && previous !== blockSourceScope))
      publish({
        ...state,
        items,
        ...(blockSourceScope && { blockSourceScope }),
        ...(replaced && { settledBlocks: undefined, streamText: "" }),
      });
    return state;
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch(
      event: SessionStreamEvent<Live>,
      nativeBlockScopes?: NativeBlockScopes,
      blockSourceScope?: string,
      addresses?: ConversationAddresses,
    ) {
      publish(
        reduceSessionStreamEvent(state, event, nativeBlockScopes, blockSourceScope, addresses),
      );
      return state;
    },
    /** A verified HTTP page can settle display identities without advancing the stream. */
    rememberNativeBlocks(items: readonly ConversationItem[]) {
      const settledBlocks = rememberSettledBlocks(state.settledBlocks, items);
      if (settledBlocks !== state.settledBlocks) state = { ...state, settledBlocks };
    },
    /** Reconcile stream-held rows with the most recent accepted HTTP history. */
    reconcileNativeBlockScopes,
    /** Replace complete control state, including omitted fields, without advancing delivery. */
    replaceLive(live: Live) {
      if (state.live)
        publish({
          ...state,
          live,
          streamText: "streamText" in live ? streamTextOf(live) : state.streamText,
        });
      return state;
    },
    clearInvalidations() {
      if (state.invalidatedDomains.length) publish({ ...state, invalidatedDomains: [] });
    },
    reset(nextSessionId = state.sessionId) {
      publish(createConversationState<Live>(nextSessionId));
    },
  };
}

export * from "./history-pagination";
export * from "./conversation-groups";
export * from "./session-events";
export * from "./session-model";
export * from "./transcript-page-cache";
