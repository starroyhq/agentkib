import {
  REMOTE_ERROR_CODES,
  conversationBlockIdentity,
  conversationBlockKey,
  conversationBlockSourceScope,
  sessionMessageFits,
} from "@agentkib/runtime-protocol";
import {
  assertUniqueConversationBlocks,
  foreignConversationSnapshot,
  mergeConversationItems,
  removeForeignConversationPreviews,
  removeForeignConversationStreamRows,
  rememberNativeBlockScopes,
  visibleConversationBlock,
  type NativeBlockScopes,
} from "./block-overlays";
import type { ConversationItem } from "./index";
import { ConversationAddresses } from "./conversation-addresses";
import {
  ConversationObservations,
  type RetainedConversationObservations,
} from "./conversation-observations";
import { HistoryOmissions } from "./history-omissions";
import {
  createHistoryPagination,
  observeHistorySource,
  rememberBlockSource,
  type HistoryPagination,
} from "./history-pagination";

export interface ConversationEvent extends ConversationItem {}

export interface ConversationEventPage {
  events: ConversationEvent[];
  next_cursor?: string;
  warnings: string[];
  block_source_scope?: string;
}

type CachedConversationPage = ConversationEventPage & {
  cachedObservations?: RetainedConversationObservations;
  cachedHistoryEpoch?: string;
};

function eventKey(item: ConversationEvent): string {
  const block = conversationBlockKey(item);
  return block === undefined ? `wire:${item.id}` : `block:${block}`;
}

function historyLookup(rows: readonly ConversationEvent[]) {
  const byId = new Map(rows.map((item) => [item.id, item]));
  let byBlock: Map<string, ConversationEvent> | undefined;
  for (const item of rows) {
    const block = conversationBlockKey(item);
    if (block !== undefined) (byBlock ??= new Map()).set(block, item);
  }
  return {
    byId,
    match(item: ConversationEvent) {
      const block = conversationBlockKey(item);
      const match = block === undefined ? undefined : byBlock?.get(block);
      if (match) return match;
      const atWireId = byId.get(item.id);
      if (atWireId && (block === undefined || conversationBlockKey(atWireId) === undefined))
        return atWireId;
    },
  };
}

function historyResult(items: ConversationEvent[]): ConversationEvent[] {
  const projection = items.some((item) => item.block_identity != null)
    ? mergeConversationItems([], items)
    : items.every(visibleConversationBlock)
      ? items
      : items.filter(visibleConversationBlock);
  assertUniqueConversationBlocks(projection, "history");
  return projection;
}

/** A verified latest page can reuse a native wire ID after a transcript replacement. */
export function removeSupersededHistoryRows(
  previous: ConversationEvent[],
  incoming: readonly ConversationEvent[],
): ConversationEvent[] {
  if (!previous.length) return previous;
  const currentScopes = new Map<string, string>();
  for (const item of incoming) {
    const identity = conversationBlockIdentity(item.block_identity);
    if (identity && !item.ephemeral) currentScopes.set(item.id, identity.scope);
  }
  if (!currentScopes.size) return previous;
  return previous.filter((item) => {
    const current = currentScopes.get(item.id);
    const existing = current && conversationBlockIdentity(item.block_identity);
    return !existing || existing.scope === current;
  });
}

export function verifiedHistoryPrecedesOverlay(
  history: ConversationEvent,
  overlay: ConversationEvent,
  pagination: HistoryPagination | undefined,
): boolean {
  if (history.ephemeral) return false;
  const source = pagination?.blockSourceScope;
  if (source && pagination.rawHistoryIds?.has(history.id))
    return conversationBlockIdentity(overlay.block_identity)?.scope !== source;
  if (!history.turn_id) return false;
  const scope = pagination?.nativeBlockScopes?.get(history.turn_id);
  return (
    scope !== undefined &&
    conversationBlockIdentity(history.block_identity)?.scope === scope &&
    conversationBlockIdentity(overlay.block_identity)?.scope !== scope
  );
}

/** An identified row is valid only in the transcript that produced it. */
export function retainHistoryForSource(
  previous: ConversationEvent[],
  pagination: HistoryPagination | undefined,
): ConversationEvent[] {
  const source = pagination?.blockSourceScope;
  if (!source) return previous;
  return previous.filter((item) => {
    const identity = conversationBlockIdentity(item.block_identity);
    return !identity || identity.scope === source;
  });
}

export interface NativeCoverage {
  items: ConversationEvent[];
  addresses?: ConversationAddresses;
  observations?: ConversationObservations;
  authoritativeTurnIds: string[];
  /** Witnesses carried by the snapshot that declared this coverage. */
  authoritativeBlockScopes?: NativeBlockScopes;
  snapshotBlockSourceScope?: string;
  removedTurnIds: string[];
  removedItemIds?: string[];
  preserveItemsOutsideCoverage?: boolean;
  historyCacheEpoch?: string;
  /** Any current history read failed; only a successful history read clears it. */
  historyRecoveryFailed?: boolean;
  historyReads?: { issued: number; applied: number; failed: number; omissions?: HistoryOmissions };
  historyPagination?: HistoryPagination;
}

export function conversationAddresses(coverage: NativeCoverage): ConversationAddresses {
  return (coverage.addresses ??= new ConversationAddresses());
}

export function normalizeHistoryPage(
  coverage: NativeCoverage,
  page: ConversationEventPage,
  observe = true,
  attempt?: HistoryReadAttempt,
): ConversationEventPage {
  const addresses = conversationAddresses(coverage);
  const scope = coverage.historyPagination?.blockSourceScope;
  addresses.acceptSource(scope);
  const omissions = attempt?.state === coverage.historyReads && attempt?.state.omissions;
  const rows =
    omissions && attempt
      ? page.events.filter((item) => !omissions.excludes(item, attempt.id, observe))
      : page.events;
  const events = addresses.rows(rows);
  if (observe) {
    const observations = (coverage.observations ??= new ConversationObservations());
    observations.acceptSource(scope);
    observations.observe(events, "history");
  }
  return { ...page, events };
}

export function cacheConversationPage(
  coverage: NativeCoverage,
  page: ConversationEventPage,
): CachedConversationPage {
  const cachedObservations = coverage.observations?.retain(page.events);
  const cachedHistoryEpoch = coverage.historyCacheEpoch;
  if (!cachedObservations && cachedHistoryEpoch === undefined) return page;
  return { ...page, cachedObservations, cachedHistoryEpoch };
}

export function restoreCachedConversationPage(
  coverage: NativeCoverage,
  cached: CachedConversationPage | undefined,
): ConversationEventPage | undefined {
  if (!cached) return;
  const { cachedObservations, cachedHistoryEpoch, ...page } = cached;
  // The first bounded snapshot on reopening can repeat the epoch of this evidence.
  coverage.historyCacheEpoch = cachedHistoryEpoch;
  observeNativeHistorySource(coverage, page);
  // A cached projection can mix history with live rows. Reuse the original
  // evidence for its visible rows, without treating the projection as history.
  if (cachedObservations) coverage.observations = new ConversationObservations(cachedObservations);
  return normalizeHistoryPage(coverage, page, false);
}

export function rememberLiveObservations(
  coverage: NativeCoverage,
  previous: ConversationEvent[],
  items: ConversationEvent[],
  source: string | undefined,
  reset: boolean,
): void {
  const observations = (coverage.observations ??= new ConversationObservations());
  if (reset) observations.reset();
  observations.acceptSource(source);
  const unchanged = new Set(previous);
  observations.observe(reset ? items : items.filter((item) => !unchanged.has(item)), "live");
}

export function retireNativeObservations(
  coverage: NativeCoverage,
  rows: readonly ConversationEvent[],
  removedTurns: ReadonlySet<string>,
  authoritativeTurns: readonly string[],
  complete: boolean,
  snapshotScope: string | undefined,
) {
  const observed = new Set(rows.map(conversationBlockKey));
  const turnScopes = rememberNativeBlockScopes(undefined, rows);
  const scope = conversationBlockSourceScope(snapshotScope);
  const authoritative = new Set(authoritativeTurns);
  const removed = (item: ConversationEvent) => {
    if (item.turn_id && removedTurns.has(item.turn_id)) return true;
    const identity = conversationBlockIdentity(item.block_identity);
    const key = conversationBlockKey(item);
    if (!identity || !key || observed.has(key)) return false;
    if (complete && scope === identity.scope) return true;
    return (
      !!item.turn_id &&
      authoritative.has(item.turn_id) &&
      (scope ?? turnScopes?.get(item.turn_id)) === identity.scope
    );
  };
  const state = coverage.historyReads;
  const source = scope ?? coverage.historyPagination?.blockSourceScope;
  const verifiedTurns =
    source && !scope
      ? authoritativeTurns.filter((turn) => turnScopes?.get(turn) === source)
      : authoritativeTurns;
  const omissions =
    state && source && ((complete && scope) || verifiedTurns.length > 0)
      ? (state.omissions ??= new HistoryOmissions())
      : undefined;
  if (omissions && source && state)
    omissions.snapshot(source, state.issued, rows, verifiedTurns, complete && !!scope);
  coverage.observations?.forgetWhere((item) => {
    if (!removed(item)) return false;
    if (state) omissions?.retire(item, state.issued);
    return true;
  });
  return removed;
}

/** Accept the source of a verified latest read without carrying old snapshot deletions across files. */
export function observeNativeHistorySource(
  coverage: NativeCoverage,
  page: ConversationEventPage,
): boolean {
  const pagination = (coverage.historyPagination ??= createHistoryPagination());
  const previous = pagination.blockSourceScope;
  observeHistorySource(pagination, page);
  return reconcileHistoryCoverage(coverage, previous);
}

export function reconcileHistoryCoverage(coverage: NativeCoverage, previous?: string): boolean {
  const pagination = coverage.historyPagination;
  const current = pagination?.blockSourceScope;
  if (!current || current === previous) return false;
  coverage.historyReads?.omissions?.acceptSource(current);
  const witness = conversationBlockSourceScope(coverage.snapshotBlockSourceScope);
  if (witness && witness !== current) rememberBlockSource(pagination, witness);
  for (const item of coverage.items) {
    const scope = conversationBlockIdentity(item.block_identity)?.scope;
    if (scope && scope !== current) rememberBlockSource(pagination, scope);
  }
  const replacesCoverage = witness
    ? witness !== current
    : !!previous || foreignConversationSnapshot(coverage.items, current);
  if (replacesCoverage) {
    // The whole snapshot belongs to its source, including rows without block IDs.
    coverage.items = [];
    coverage.authoritativeTurnIds = [];
    coverage.authoritativeBlockScopes = undefined;
    coverage.snapshotBlockSourceScope = undefined;
    coverage.removedTurnIds = [];
    coverage.removedItemIds = undefined;
  }
  return replacesCoverage || previous !== undefined;
}
export interface HistoryReadAttempt {
  state: NonNullable<NativeCoverage["historyReads"]>;
  id: number;
}
export function beginHistoryRead(coverage: NativeCoverage): HistoryReadAttempt {
  const state = (coverage.historyReads ??= { issued: 0, applied: 0, failed: 0 });
  return { state, id: ++state.issued };
}
export function failHistoryRead(coverage: NativeCoverage, attempt: HistoryReadAttempt): boolean {
  const { state, id } = attempt;
  if (coverage.historyReads !== state || id < state.applied || id < state.failed) return false;
  state.failed = id;
  coverage.historyRecoveryFailed = true;
  return true;
}
export function completeHistoryRead(coverage: NativeCoverage, attempt: HistoryReadAttempt): void {
  const { state, id } = attempt;
  if (coverage.historyReads !== state) return;
  state.applied = Math.max(state.applied, id);
  if (id >= state.failed) coverage.historyRecoveryFailed = false;
}
export function hasAppliedNewerHistory(
  coverage: NativeCoverage,
  attempt: HistoryReadAttempt,
): boolean {
  return (
    coverage.historyReads === attempt.state &&
    attempt.id < attempt.state.applied &&
    !coverage.historyRecoveryFailed
  );
}
/** A bounded stream window can update an anchor but cannot move it. */
function mergeUnorderedCoverage(
  visible: ConversationEvent[],
  native: ConversationEvent[],
  persisted: ReadonlySet<string> | undefined,
  sameNativeSnapshot: boolean,
) {
  const positions = new Map(visible.map(({ id }, index) => [id, index]));
  const updates = new Map(native.map((item) => [item.id, item]));
  const verifiedTurns = rememberCoverageTurns(visible, native);
  const turnEnds = new Map<string, number>();
  const turnKey = (item: ConversationEvent) => {
    if (!item.turn_id) return;
    const scopes = verifiedTurns.get(item.turn_id);
    const verified =
      conversationBlockKey(item) && conversationBlockIdentity(item.block_identity)?.scope;
    const scope = verified ?? (scopes?.size === 1 ? scopes.values().next().value : undefined);
    if (scope !== undefined) return JSON.stringify([scope, item.turn_id]);
  };
  for (const [index, item] of visible.entries()) {
    const turn = turnKey(item);
    if (turn !== undefined) turnEnds.set(turn, index);
  }

  const gaps = new Map<number, ConversationEvent[]>();
  let previous = visible.length - 1;
  for (const item of native) {
    const position = positions.get(item.id);
    if (position !== undefined) {
      previous = position;
      continue;
    }
    const turn = turnKey(item);
    const opener = visible[previous + 1];
    // A raw opener can exist without block proof. Keep the response at its
    // window anchor unless the snapshot actually associates it with that turn.
    const unprovedOpener =
      opener &&
      isTurnOpening(opener) &&
      opener.id === opener.turn_id &&
      persisted?.has(opener.id) &&
      !conversationBlockKey(opener) &&
      (item.kind === "agent-message" || item.kind === "tool-summary") &&
      (!sameNativeSnapshot || item.turn_id !== opener.turn_id);
    const anchor =
      (turn === undefined ? undefined : turnEnds.get(turn)) ??
      (!item.turn_id || unprovedOpener ? previous : visible.length - 1);
    const after = gaps.get(anchor);
    if (after) after.push(item);
    else gaps.set(anchor, [item]);
  }
  const projected = historyResult([
    ...(gaps.get(-1) ?? []),
    ...visible.flatMap((item, index) => [updates.get(item.id) ?? item, ...(gaps.get(index) ?? [])]),
  ]);
  assertUnorderedCoverageOrder(visible, projected);
  return projected;
}

function rememberCoverageTurns(visible: ConversationEvent[], incoming: ConversationEvent[]) {
  const turns = new Map<string, Set<string>>();
  for (const item of [...visible, ...incoming]) {
    const scope = conversationBlockIdentity(item.block_identity)?.scope;
    if (!item.turn_id || !scope || !conversationBlockKey(item)) continue;
    const scopes = turns.get(item.turn_id);
    if (scopes) scopes.add(scope);
    else turns.set(item.turn_id, new Set([scope]));
  }
  return turns;
}

function assertUnorderedCoverageOrder(before: ConversationEvent[], after: ConversationEvent[]) {
  if ((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV !== true) return;
  const keys = new Map(
    before.map((item) => {
      const identity = conversationBlockIdentity(item.block_identity);
      // Sibling blocks can still be ordered by their native indexes.
      const key =
        identity && conversationBlockKey(item)
          ? JSON.stringify([item.turn_id, identity.scope, identity.message])
          : item.id;
      return [eventKey(item), key];
    }),
  );
  const surviving = new Set(after.map(eventKey));
  const prior = [...keys].flatMap(([id, key]) => (surviving.has(id) ? [key] : []));
  const current = after.flatMap((item) => {
    const key = keys.get(eventKey(item));
    return key === undefined ? [] : [key];
  });
  if (prior.some((key, index) => current[index] !== key))
    console.warn("conversation-partial-order-changed");
}

export function mergeNativeCoverage(history: ConversationEvent[], coverage: NativeCoverage) {
  const rows = mergeNativeRows(history, coverage);
  return coverage.observations?.project(rows) ?? rows;
}

function mergeNativeRows(history: ConversationEvent[], coverage: NativeCoverage) {
  const pagination = coverage.historyPagination;
  const scope = pagination?.nativeBlockScopes;
  const source = pagination?.blockSourceScope;
  const snapshotSource = conversationBlockSourceScope(coverage.snapshotBlockSourceScope);
  const sameNativeSnapshot = source !== undefined && snapshotSource === source;
  history = retainHistoryForSource(history, pagination);
  // A later item upsert cannot add proof to an earlier complete-turn assertion.
  const authoritative = coverage.authoritativeTurnIds.filter((turn) => {
    const current = source ?? scope?.get(turn);
    return (
      current === undefined ||
      (snapshotSource ?? coverage.authoritativeBlockScopes?.get(turn)) === current
    );
  });
  const excluded = new Set([...authoritative, ...coverage.removedTurnIds]);
  const removed = new Set(coverage.removedTurnIds);
  const removedItems = new Set(coverage.removedItemIds);
  let visible = removeForeignConversationPreviews(history, scope).filter(
    (item) =>
      (!removedItems.has(item.id) || conversationBlockKey(item) !== undefined) &&
      (!item.turn_id ||
        (!removed.has(item.turn_id) &&
          (!excluded.has(item.turn_id) || coverage.historyReads?.omissions?.reopened(item)))),
  );
  let visibleIds: Set<string> | undefined;
  const loaded = historyLookup(history);
  const native = removePersistedOverlays(
    removeForeignConversationStreamRows(coverage.items, scope, source),
    visible,
    coverage.preserveItemsOutsideCoverage,
  ).flatMap((item) => {
    if (
      (removedItems.has(item.id) && conversationBlockKey(item) === undefined) ||
      (item.turn_id && removed.has(item.turn_id))
    )
      return [];
    // A replacement transcript can reuse a row ID while assigning it a different turn.
    const atWireId = source || scope?.size ? loaded.byId.get(item.id) : undefined;
    if (atWireId && verifiedHistoryPrecedesOverlay(atWireId, item, pagination)) {
      visibleIds ??= new Set(visible.map(({ id }) => id));
      if (visibleIds.has(item.id)) {
        // Keep verified overlaps in snapshot order without using their payload.
        // Dropping them would append the snapshot's older rows at the tail.
        return sameNativeSnapshot &&
          !item.ephemeral &&
          item.kind === atWireId.kind &&
          pagination?.rawHistoryIds?.has(item.id)
          ? [atWireId]
          : [];
      }
    }
    const existing = loaded.match(item);
    const block = conversationBlockKey(item);
    if (item.ephemeral && existing && !existing.ephemeral) {
      if (block !== undefined && conversationBlockKey(existing) === block) {
        // An authoritative turn can hide the earlier history window. Keep
        // its confirmed item in place if the replacement is only a preview.
        visibleIds ??= new Set(visible.map(({ id }) => id));
        return visibleIds.has(existing.id) || (existing.turn_id && removed.has(existing.turn_id))
          ? []
          : [existing];
      }
    }
    // Leaving the history row in place also keeps its native ordering.
    if (
      item.ephemeral &&
      item.kind === "tool-summary" &&
      existing?.kind === "tool-summary" &&
      !existing.ephemeral
    )
      return [];
    // A bounded baseline can verify identity and order without carrying all
    // the text already loaded from history. Keep the fuller agreeing copy.
    if (
      (!coverage.observations || block === undefined) &&
      item.truncated &&
      typeof item.content === "string" &&
      typeof existing?.content === "string" &&
      existing.content.length > item.content.length &&
      existing.content.startsWith(item.content)
    )
      return [{ ...item, content: existing.content, truncated: existing.truncated }];
    return [item];
  });
  if (sameNativeSnapshot && coverage.preserveItemsOutsideCoverage) {
    visible = retireSupersededCodexEnds(visible, native);
  }
  if (
    coverage.preserveItemsOutsideCoverage &&
    (visible.some(conversationBlockKey) || native.some(conversationBlockKey))
  )
    return mergeUnorderedCoverage(visible, native, pagination?.rawHistoryIds, sameNativeSnapshot);
  // Sources without verified rows retain the existing window semantics.
  const nativeIds = pagination?.rawHistoryIds;
  const ordered = coverage.preserveItemsOutsideCoverage
    ? keepLateStreamToolsInPlace(visible, native, pagination)
    : { visible, native };
  const merged = mergeOrderedPersistedHistory(
    ordered.visible,
    ordered.native,
    "latest",
    coverage.preserveItemsOutsideCoverage,
  );
  return source && nativeIds && (snapshotSource === undefined || sameNativeSnapshot)
    ? orderTurnOpeners(merged, nativeIds, source, sameNativeSnapshot)
    : merged;
}

function isCodexTurnEnd(item: ConversationEvent) {
  return !!item.turn_id && item.id === `codex-turn-end:${item.turn_id}`;
}

/** A snapshot can confirm the same standalone result ID after withdrawing it. */
export function mergeRemovedConversationItems(
  previous: readonly string[] | undefined,
  removed: readonly string[],
  snapshot: readonly ConversationEvent[] | undefined,
): string[] {
  const confirmed = new Set(
    snapshot?.filter((item) => isCodexTurnEnd(item) && item.turn_meta?.outcome).map(({ id }) => id),
  );
  return [...new Set([...(previous ?? []).filter((id) => !confirmed.has(id)), ...removed])];
}

/** A confirmed body result supersedes a standalone result still held on an older page. */
function retireSupersededCodexEnds(visible: ConversationEvent[], native: ConversationEvent[]) {
  let replaced: Set<string> | undefined;
  for (const item of native) {
    const turn = item.turn_id;
    if (!turn || item.ephemeral || isCodexTurnEnd(item)) continue;
    const outcome = item.turn_meta?.outcome;
    if (outcome === "completed" || outcome === "aborted" || outcome === "failed")
      (replaced ??= new Set()).add(turn);
  }
  const turns = replaced;
  if (!turns) return visible;
  return visible.filter((item) => {
    const turn = item.turn_id;
    return !(
      turn &&
      turns.has(turn) &&
      isCodexTurnEnd(item) &&
      item.kind === "agent-message" &&
      !item.content &&
      item.turn_meta?.outcome
    );
  });
}

function isTurnOpening(item: ConversationEvent) {
  // A live user echo can open the next turn before it has a turn ID.
  return item.kind === "user-message" && !item.ephemeral;
}

/** A late upsert outside native history can update a displayed tool after the stream window moves. */
function keepLateStreamToolsInPlace(
  visible: ConversationEvent[],
  native: ConversationEvent[],
  pagination: HistoryPagination | undefined,
) {
  let opening: ConversationEvent | undefined;
  let openingInPage = -1;
  let positions: Map<string, number> | undefined;
  const persisted = pagination?.rawHistoryIds ?? pagination?.persisted;
  if (!persisted) return { visible, native };
  const turnStarts = new Map<string, number>();
  const updates = new Map<string, ConversationEvent>();
  for (const [index, item] of native.entries()) {
    if (item.turn_id && !item.ephemeral && !turnStarts.has(item.turn_id))
      turnStarts.set(item.turn_id, index);
    if (isTurnOpening(item)) {
      opening = item;
      openingInPage = index;
    }
    if (
      !opening ||
      item.kind !== "tool-summary" ||
      item.ephemeral ||
      !item.turn_id ||
      item.turn_id === opening.turn_id ||
      persisted.has(item.id)
    )
      continue;
    positions ??= new Map(visible.map(({ id }, index) => [id, index]));
    const toolIndex = positions.get(item.id);
    const openingIndex = positions.get(opening.id);
    if (toolIndex === undefined) continue;
    const beforeOpening =
      openingIndex === undefined
        ? (turnStarts.get(item.turn_id) ?? Infinity) < openingInPage
        : toolIndex < openingIndex && visible[openingIndex]?.turn_id === opening.turn_id;
    if (!beforeOpening) continue;
    const existing = visible[toolIndex]!;
    if (
      !existing.ephemeral &&
      existing.kind === item.kind &&
      existing.turn_id === item.turn_id &&
      eventKey(existing) === eventKey(item)
    )
      updates.set(item.id, item);
  }
  return updates.size
    ? {
        visible: visible.map((item) => updates.get(item.id) ?? item),
        native: native.filter((item) => !updates.has(item.id)),
      }
    : { visible, native };
}

function orderTurnOpeners(
  items: ConversationEvent[],
  nativeIds: ReadonlySet<string>,
  source: string,
  sameNativeSnapshot: boolean,
): ConversationEvent[] {
  const firstResponseItem = new Map<string, number>();
  const openers = new Map<number, ConversationEvent>();
  const moved = new Set<number>();
  for (const [index, item] of items.entries()) {
    const turn = item.turn_id;
    if (!turn) continue;
    if (
      (item.kind === "agent-message" || item.kind === "tool-summary") &&
      (sameNativeSnapshot || conversationBlockIdentity(item.block_identity)?.scope === source) &&
      !firstResponseItem.has(turn)
    ) {
      firstResponseItem.set(turn, index);
    } else if (
      item.kind === "user-message" &&
      !item.ephemeral &&
      item.id === turn &&
      nativeIds.has(item.id)
    ) {
      const first = firstResponseItem.get(turn);
      if (first === undefined) continue;
      // The raw turn starts here. The stream can see output before its
      // bounded native snapshot has caught up to the input.
      openers.set(first, item);
      moved.add(index);
    }
  }
  if (!moved.size) return items;
  return items.flatMap((item, index) => {
    if (moved.has(index)) return [];
    const opener = openers.get(index);
    return opener ? [opener, item] : [item];
  });
}

/** A final answer alone does not prove that a bounded history page covers its whole turn. */
export function removePersistedOverlays(
  previous: ConversationEvent[],
  incoming: ConversationEvent[],
  preserveOutsideCoverage = false,
) {
  const finished = new Set(
    incoming
      .filter(
        (item) =>
          item.kind === "agent-message" && item.message_phase === "final_answer" && item.turn_id,
      )
      .map((item) => item.turn_id),
  );
  const firstItems = new Map<string, ConversationEvent>();
  for (const item of incoming)
    if (item.turn_id && !firstItems.has(item.turn_id)) firstItems.set(item.turn_id, item);
  const completed = preserveOutsideCoverage
    ? new Set([...finished].filter((turn) => turn && firstItems.get(turn)?.kind === "user-message"))
    : finished;
  const persistedIds = new Set(
    preserveOutsideCoverage
      ? incoming
          .filter((item) => !item.ephemeral && item.turn_id && finished.has(item.turn_id))
          .map((item) => item.id)
      : [],
  );
  const { match: persistedItem } = historyLookup(incoming.filter((item) => !item.ephemeral));
  return previous.filter((item) => {
    if (!visibleConversationBlock(item)) return false;
    if (!item.ephemeral) return true;
    const persisted = persistedItem(item);
    const block = conversationBlockKey(item);
    if (persisted && block !== undefined && conversationBlockKey(persisted) === block) return false;
    // A bounded native preview must not hide a fuller persisted copy of the
    // same item. Require the prefix to agree so stale history cannot undo edits.
    if (
      item.truncated &&
      typeof item.content === "string" &&
      typeof persisted?.content === "string" &&
      persisted.content.startsWith(item.content) &&
      (!persisted.truncated || persisted.content.length > item.content.length)
    )
      return false;
    return !persistedIds.has(item.id) && (!item.turn_id || !completed.has(item.turn_id));
  });
}
export function mergePersistedHistory(
  previous: ConversationEvent[],
  incoming: ConversationEvent[],
  preserveOutsideCoverage = false,
) {
  const result = mergeConversationItems(
    removePersistedOverlays(previous, incoming, preserveOutsideCoverage),
    incoming,
  );
  assertUniqueConversationBlocks(result, "history");
  return result;
}

/** Start from HTTP order and retain newer live delivery if it arrived during the read. */
export function mergeOpeningHistory(
  previous: ConversationEvent[],
  incoming: ConversationEvent[],
  acceptNewScope: boolean,
  preserveOutsideCoverage: boolean | undefined,
) {
  const loaded = acceptNewScope ? removeSupersededHistoryRows(previous, incoming) : previous;
  const page = acceptNewScope ? incoming : removeSupersededHistoryRows(incoming, previous);
  return mergeConversationItems(
    mergeOrderedPersistedHistory(loaded, page, "older", preserveOutsideCoverage),
    removePersistedOverlays(loaded, page, preserveOutsideCoverage),
  );
}

/** Merge one contiguous history page without losing loaded pages or its native order. */
export function mergeOrderedPersistedHistory(
  previous: ConversationEvent[],
  incoming: ConversationEvent[],
  direction: "latest" | "older",
  preserveOutsideCoverage = false,
  beforeItemIds: readonly string[] = [],
  afterItemIds: readonly string[] = [],
): ConversationEvent[] {
  const page = mergeConversationItems([], incoming);
  const { match: pageItem } = historyLookup(page);
  const loaded = mergeConversationItems([], previous);
  const retainedIds = new Set(
    removePersistedOverlays(loaded, page, preserveOutsideCoverage).map((item) => item.id),
  );
  // A persisted replacement can retire an ephemeral row without retiring its
  // position. Keep that ID as an anchor, but always use the incoming contents.
  const retained = loaded.filter((item) => retainedIds.has(item.id) || pageItem(item));
  const prefix: ConversationEvent[] = [];
  const gaps = new Map<string, ConversationEvent[]>();
  const preferredRows = new Map<string, ConversationEvent>();
  let anchor: string | undefined;
  for (const item of retained) {
    const overlap = pageItem(item);
    if (overlap) {
      anchor = eventKey(overlap);
      const block = conversationBlockKey(overlap);
      if (
        overlap.ephemeral === true &&
        item.ephemeral !== true &&
        block !== undefined &&
        conversationBlockKey(item) === block
      ) {
        preferredRows.set(anchor, item);
      }
      gaps.set(anchor, []);
    } else if (anchor === undefined) prefix.push(item);
    else gaps.get(anchor)!.push(item);
  }
  if (anchor === undefined) {
    // A page filling a history-only gap has no shared IDs. Its caller can
    // still identify the loaded range immediately after that gap.
    const beforeIds = new Set(beforeItemIds);
    const boundary = retained.findIndex((item) => beforeIds.has(item.id));
    if (boundary >= 0)
      return historyResult([...retained.slice(0, boundary), ...page, ...retained.slice(boundary)]);
    // An empty latest page has no newer boundary. Its continuation still
    // follows the older window even if a later gap has since added newer rows.
    const afterIds = new Set(afterItemIds);
    let after = -1;
    for (let index = 0; index < retained.length; index++)
      if (afterIds.has(retained[index].id)) after = index;
    if (after >= 0)
      return historyResult([
        ...retained.slice(0, after + 1),
        ...page,
        ...retained.slice(after + 1),
      ]);
    return historyResult(direction === "older" ? [...page, ...retained] : [...retained, ...page]);
  }

  // Preserve the gaps between shared anchors. Rows from earlier proved turns
  // in the loaded suffix stay before newer turns in the incoming page.
  const suffix = gaps.get(anchor)!;
  gaps.delete(anchor);
  let trailing = suffix;
  if (suffix.length && anchor !== eventKey(page[page.length - 1]!)) {
    const anchorIndex = page.findIndex((item) => eventKey(item) === anchor);
    const turnEnds = new Map<string, number>();
    let latestTurnBoundary = -1;
    for (const [index, item] of page.entries()) {
      if (item.ephemeral) continue;
      if (item.turn_id) turnEnds.set(item.turn_id, index);
      if (item.turn_id || isTurnOpening(item)) latestTurnBoundary = index;
    }
    trailing = suffix.filter((item) => {
      const end = !item.ephemeral && item.turn_id ? turnEnds.get(item.turn_id) : undefined;
      if (end === undefined) return true;
      const boundary = Math.max(anchorIndex, end);
      if (boundary >= latestTurnBoundary) return true;
      const key = eventKey(page[boundary]!);
      const rows = gaps.get(key);
      if (rows) rows.push(item);
      else gaps.set(key, [item]);
      return false;
    });
  }
  const merged = prefix;
  for (const item of page) {
    const key = eventKey(item);
    merged.push(preferredRows.get(key) ?? item);
    for (const retainedItem of gaps.get(key) ?? []) merged.push(retainedItem);
  }
  for (const item of trailing) merged.push(item);
  return historyResult(merged);
}

/**
 * Merge a persisted history window first, then append live rows as a separate
 * overlay. A page direction describes persisted windows only. It must not be
 * inferred from, or overridden by, a report's occurredAt metadata because that
 * timestamp is not a transcript-window anchor.
 */
export function mergePersistedHistoryWithLive(
  previousPersisted: ConversationEvent[],
  incoming: ConversationEvent[],
  live: ConversationEvent[],
  direction: "latest" | "older",
  preserveOutsideCoverage = false,
): ConversationEvent[] {
  const ordered = mergeOrderedPersistedHistory(
    previousPersisted,
    incoming,
    direction,
    preserveOutsideCoverage,
  );
  return historyResult(mergeConversationItems(ordered, live));
}

export function isValidMessage(message: string, hasAttachments = false, limitBytes?: number) {
  return (!!message.trim() || hasAttachments) && sessionMessageFits(message, limitBytes);
}
export const CLAUDE_MISSING_HISTORY_WARNING = "CLAUDE_TRANSCRIPT_MISSING";

/** A fresh latest page replaces source availability warnings, but not diagnostics for retained rows. */
export function mergeLatestHistoryWarnings(
  previous: readonly string[] | undefined,
  latest: readonly string[],
): string[] {
  const retained = previous?.filter(
    (warning) =>
      warning !== CLAUDE_MISSING_HISTORY_WARNING &&
      warning !== REMOTE_ERROR_CODES.dshHistoryTimeout &&
      warning !== REMOTE_ERROR_CODES.dshHistoryUnavailable,
  );
  return [...new Set([...(retained ?? []), ...latest])];
}

export function mergeLatestPage(
  previous: ConversationEventPage | undefined,
  latest: ConversationEventPage,
): ConversationEventPage {
  const events = historyResult(latest.events);
  const latestPage = events === latest.events ? latest : { ...latest, events };
  if (!previous || events.length === 0) return latestPage;
  const initial = events[0];
  const block = conversationBlockKey(initial);
  const first = previous.events.findIndex(
    (event) =>
      event.id === initial.id || (block !== undefined && block === conversationBlockKey(event)),
  );
  if (first < 0) return latestPage;
  let loaded: ReturnType<typeof historyLookup> | undefined;
  const rows = events.map((item) => {
    const key = conversationBlockKey(item);
    if (key === undefined) return item;
    const existing = (loaded ??= historyLookup(previous.events)).match(item);
    if (item.ephemeral && existing && !existing.ephemeral && key === conversationBlockKey(existing))
      return existing;
    return item;
  });
  return {
    ...latest,
    events: historyResult([...previous.events.slice(0, first), ...rows]),
    next_cursor: previous.next_cursor,
    warnings: mergeLatestHistoryWarnings(previous.warnings, latest.warnings),
  };
}
